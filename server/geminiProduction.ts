// Producción en Gemini web (12/15/2026, pedido del Video 35): las imágenes de referencia (Etapa 4), las imágenes
// iniciales y los clips (Etapa 6) se crean solos en Gemini web («Create image» 16:9 y «Create video» 10 s), uno tras
// otro, Gemini revisa cada clip contra su prompt y lo que sale mal se rehace. Todo se guarda en la carpeta del
// documental con los nombres de siempre, así que la app los encuentra como si vinieran de Flow.
// Con «Flow» (lo de siempre) nada de esto corre: el usuario pega los prompts en Flow a mano y la extensión no toca Flow.
//
// La Mac hace todo el trabajo; la página solo elige Flow/Gemini, pulsa Empezar/Parar y muestra el estado (igual en el
// iPhone). La elección y el estado viven aquí (data/gemini-production/<docId>.json), fuera del documento, para no
// tocar el guardado de los documentales.
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { parseBase64DataUrl } from './dataUrl';
import { currentRssMB, formatVideoSaveErrorLog, removeVideoRescueCopy, saveVideoRescueCopy } from './videoRescue';
import {
  FlowCdpDriver,
  FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO,
  checkFlowCdpAvailability,
  closeDedicatedFlowChrome,
  flowChromeActiveOps,
  flowChromeLastUsedAt,
  flowChromeLog,
  launchDedicatedFlowChrome,
  lookAtFlowChrome,
  showDedicatedFlowChrome,
  chunkFlowBatch,
  flowInitialImageName,
  flowVideoClipName,
  buildFlowRefsBatchPrompt,
  buildFlowInitialImagesBatchPrompt,
  buildFlowVideosBatchPrompt,
  buildFlowDeleteAndRedoPrompt,
  flowDeleteFirst,
  flowPortalPlateName,
  buildFlowPortalPlatesBatchPrompt,
  cameraWithoutTripod,
} from './flowCdpDriver';
import { createFlowChromeKeeper } from './flowChromeKeeper';
import { isPortalClip, portalPlatesOf, portalPlateFileOf, portalTypeOf, renderPortalClip } from './portalClip';
import { NO_SHEET_NOTE, closeLookPrompt, goesAlong, isFramePairClip, joinFullTurn, measureCloser, measureGrounds, measureTurn, noteWithSheet, picturesAnswer, runPairScenes, turnReviewNote, yearSaidMost } from './turnScenes';
import { CLOSE_LOOK_ON, closeLookQuestion, enlargedPieces } from './closeLook';
import { asksForCameraTurns, cameraTurnOf, cameraTurnOfText, turnOfSomebodyIdle } from '../src/utils/cameraTurns';
import { asksForCloseUps } from '../src/utils/objectCloseUps';
import { resolveRefFile } from './refCache';
import {
  buildContinuityPreAnimatePrompt,
  computeContinuityPreAnimateFingerprint,
  selectPreAnimateAttachments,
} from './continuityCheck';
import {
  appendContinuityAddendumToPrompt,
  createSheetFileTracker,
  defaultRefCacheStoreRoot,
  evaluateDocContinuityGate,
  isRefCacheWiringEnabled,
  mergeStripIntoVideoReviewAttachments,
  persistDataUrlRefToCache,
  persistFileRefToCache,
  prepareClipRefStrip,
  resolveClipContinuityRefs,
} from './refCacheWiring';
import {
  REVIEW_COPY_MAX_BYTES,
  REVIEW_MAX_SECONDS,
  REVIEW_SOURCE_MAX_BYTES,
  checkReviewFile,
  fileReviewPrompt,
  hasVerdict,
  lightCopyArgs,
  mp4Seconds,
  runInBackground,
  sceneRequestOf,
} from './reviewFile';
import {
  GEOMETRY_FLIP_MAX_SECONDS,
  GEOMETRY_FLIP_MIN_SECONDS,
  buildGeometryFlipPrompt,
  createGeometryFlipStrip,
  parseGeometryFlipAnswer,
  shouldCheckGeometryFlip,
} from './geometryFlipCheck';
import { characterSheetsOf, pictureSheetsOf, resolveClipFlowVideoEngine } from '../src/utils/smartParsers';
import {
  decideClipVideoRoute,
  applyPaidReservationPolicy,
  type PaidAttemptReservation,
  type PaidReservationEvent,
} from './peopleClipRouting';
import { sheetsInText, type PictureSheet } from '../src/utils/characterSheets';
import { isCinemaDirectionV2Doc } from '../src/types';
import {
  buildContactSheet,
  buildPreAnimateImagePrompt,
  computePreAnimateFingerprint,
  createReviewSemaphore,
  extractPrevClipLastFrame,
  inspectClipLocally,
  parsePreAnimateImageReview,
  redoReasonFrom,
  runBackgroundProcess,
} from './clipReviewTools';
import { DEFAULT_THREE_LANE_SWITCH_PATH, readThreeLaneSwitch, type ThreeLaneLiveBridge, type VideoLane } from './threeLaneDispatcher';

export type GeminiProdEngine = 'FLOW' | 'FLOW_AUTO' | 'GEMINI' | 'VIDS';
type StepState = 'pending' | 'working' | 'done' | 'error' | 'skipped';
type Verdict = 'ok' | 'warn' | 'bad';

interface ClipReview {
  verdict: Verdict;
  cause: 'imagen' | 'video' | '';
  objects: string;
  people?: string;
  summary: string;
  /** actionable fix from ARREGLO: or local pre-filter, fed into Flow delete+redo prompts */
  fix?: string;
  at: number;
  videoFile: string;
}

/**
 * 12/18/2026 (user: «que evalúe las imágenes iniciales antes de crear los clips… que valga para todos los clips»): Gemini
 * checks the initial image against its prompt before its video is made. Kept per picture (its content's hash), so the
 * same picture is never checked twice.
 */
interface ImageCheck {
  verdict: Verdict;
  summary: string;
  /** actionable fix from ARREGLO:, fed into Flow delete+redo prompts */
  fix?: string;
  /** «Debe verse:» / «No debe verse:», the short list Gemini takes out of the prompts */
  mustSee?: string;
  mustNot?: string;
  file: string;
  hash: string;
  at: number;
  /** how long the check took */
  ms: number;
  /** two pictures checked and the last one still wrong: the clip went on to its video, for the user to decide */
  gaveUp?: boolean;
}

export interface PreAnimateCheck {
  verdict: Verdict;
  summary: string;
  luzVela?: 'ok' | 'fail';
  /** Strictly warning-only until validated on new clips (never blocks, deletes, or remakes). */
  mode: 'warn-only';
  blocked: false;
  hasPrevFrame: boolean;
  file: string;
  hash: string;
  imageHash?: string;
  at: number;
  ms: number;
}

/** Pure builder guaranteeing pre-animate checks remain strictly non-blocking (`mode: 'warn-only', blocked: false`). */
export function buildNonBlockingPreAnimateResult(
  rawText: string,
  meta: { hasPrevFrame: boolean; file: string; hash: string; imageHash?: string; at?: number; ms: number }
): PreAnimateCheck {
  const parsed = parsePreAnimateImageReview(rawText);
  return {
    verdict: parsed.verdict,
    summary: parsed.summary,
    ...(parsed.luzVela ? { luzVela: parsed.luzVela } : {}),
    mode: 'warn-only',
    blocked: false,
    hasPrevFrame: meta.hasPrevFrame,
    file: meta.file,
    hash: meta.hash,
    ...(meta.imageHash ? { imageHash: meta.imageHash } : {}),
    at: meta.at ?? Date.now(),
    ms: meta.ms,
  };
}

interface ClipJobState {
  n: number;
  image: StepState;
  video: StepState;
  imageFile?: string;
  videoFile?: string;
  imageAttempts: number;
  videoAttempts: number;
  review?: ClipReview;
  reviews?: ClipReview[];
  /** the check of the initial image before its video (12/18/2026) */
  imageCheck?: ImageCheck;
  /** pictures checked in this run (at most MAX_IMAGE_CHECKS) */
  imageChecks?: number;
  /** warning-only 7-point pre-animation check (paso1-antes, 12/27/2026): never blocks or remakes */
  preAnimateCheck?: PreAnimateCheck;
  /** Total failed attempts for people clips across Vids and Flow (12/27/2026). */
  peopleFailedAttempts?: number;
  /** True once a paid Flow Omni 1.2 Flash attempt already failed for this clip (never pays twice). */
  flowPaidFailed?: boolean;
  /** Last video engine that produced or attempted this clip. */
  lastVideoEngine?: 'VIDS' | 'FLOW_OMNI' | 'FLOW_LOWER' | 'GEMINI';
  /** Permanent clip identity key (survives clip renumbering). */
  clipKey?: string;
  /** Write-ahead reservation saved to disk BEFORE sending any paid Flow Omni order. */
  paidAttemptReservation?: PaidAttemptReservation;
  /** Replacement candidate kept aside when review returned warn or failed/stopped before finishing. */
  pendingCandidate?: { file: string; path: string; verdict: 'warn' | 'unreviewed'; reason: string; at: number };
  /** Set when a people clip is waiting for Google Vids (busy, limit, failed, or missing corrected image). */
  waitingForVids?: { reason: string; at: number; rateLimited?: boolean };
  note?: string;
  updatedAt: number;
  /**
   * 12/17/2026: the video to be replaced (rejected by the review, or «Rehacer»). It stays in the folder, and the
   * documentary keeps pointing at it, until the new one is saved (saving removes the old one); a stop or a restart in
   * between leaves the clip with a video that exists. Pending while that file is there with the same mtime.
   */
  replaceVideo?: { file: string; mtimeMs: number };
  /**
   * «Rehacer» asked by hand in «Flow (automático)», and whether its picture goes too: what is in Flow from before is
   * deleted and made again instead of being downloaded again. In an ordinary scene `redoAsked` goes into `redoSent` when
   * the order of the clip goes out, and `redoPictures` is forgotten when the new picture is in Flow (a scene with two
   * pictures has its own way: server/turnScenes.ts).
   */
  redoAsked?: boolean;
  redoPictures?: boolean;
  /** of the same scenes: the ending picture insists on copying the ground of the starting one */
  copiedGround?: boolean | string;
  /** … and its half turn was asked for in two videos, not in one take as before the night of 12/24/2026 */
  inQuarters?: boolean;
  /** … and the clip that was in the folder when «Rehacer» was pressed, not a rejected one, with its review */
  stays?: { review?: ClipReview };
  /** what its last review said, when it said ❌ */
  redoReason?: string;
  /**
   * An ordinary scene: the order to make its clip again has gone to Flow (written just before it goes, for a run can be
   * cut while Flow answers), and the new one is not in the folder yet: what asked for it (the ❌ of its review, «Rehacer»
   * by hand) waits here. A run that stops there only brings what Flow has, and does not delete it and pay for another;
   * if that turns out to be the take of before, all of it is put back and the next run asks again. Forgotten when the
   * new clip is saved.
   */
  redoSent?: { review?: ClipReview; redoAsked?: boolean };
  /** its picture did not come with the sheet of its character and was made without it (in Flow, until it is made again by hand) */
  noSheet?: boolean;
}

interface RefJobState {
  tag: string;
  status: StepState;
  file?: string;
  note?: string;
  updatedAt: number;
}

interface ProdJob {
  docId: string;
  engine: GeminiProdEngine;
  running: boolean;
  stopRequested?: boolean;
  phase: 'idle' | 'refs' | 'clips' | 'done' | 'stopped' | 'error' | 'limit';
  step: string;
  scope?: 'all' | 'refs' | 'clips';
  review?: boolean;
  startedAt?: number;
  finishedAt?: number;
  updatedAt: number;
  current?: { kind: 'ref' | 'image' | 'video' | 'review' | 'broll'; clip?: number; tag?: string; since: number };
  /** what the checks of the initial images cost in this run (12/18/2026): pictures checked, rejected, given up on, and
   * the time they took (`ms`) and the time the videos waited for them (`waitMs`) */
  imageCheckStats?: { checked: number; rejected: number; remade: number; gaveUp: number; ms: number; waitMs: number };
  refs: Record<string, RefJobState>;
  clips: Record<string, ClipJobState>;
  /** Paid/failure history keyed by permanent clip identity (`clipIdentityKey`), surviving renumbering. */
  clipHistory?: Record<
    string,
    {
      peopleFailedAttempts?: number;
      flowPaidFailed?: boolean;
      lastVideoEngine?: ClipJobState['lastVideoEngine'];
      paidAttemptReservation?: ClipJobState['paidAttemptReservation'];
      updatedAt: number;
    }
  >;
  log: string[];
  lastError?: string;
  /** «Vids» engine: the Google Vids document where this documentary's clips are made (made on the first clip) */
  vidsDocUrl?: string;
  /** «Flow (automático)» engine: the Google Flow project URL and chat URL operated via CDP (no extension) */
  flowProjectUrl?: string;
  flowChatUrl?: string;
}

/** One first-person shot of a «Tú estás ahí» trailer (12/18/2026): its own picture and video, not a documentary clip. */
export interface PovShotOrder {
  n: number;
  /** English: the opening frame, seen through the person's eyes */
  imagePrompt: string;
  /** English: what happens during the shot */
  videoPrompt: string;
  /** Length to ask for (Vids: any whole second from 3 to 15; Gemini makes its own length) */
  seconds: number;
  /** Anybody is seen: these are always made in Vids */
  hasPeople?: boolean;
  /** Its file is already there: it is only reviewed, never made again nor taken away */
  reviewOnly?: boolean;
  /** Stop after generating and reviewing the opening image (used by POV Contemplativo group image review before animating) */
  imageOnly?: boolean;
  /** Content fingerprint (`sceneFileMark`) of the approved opening image; refuses to animate if the file changes */
  approvedImageMark?: string;
}
/** What Gemini said of a scene, tied to the very file bytes and prompt it saw. */
export interface OwnSceneVerdict {
  mark: string;
  promptMark?: string;
  verdict: 'ok' | 'warn' | 'bad';
  summary: string;
  at: number;
}
export type SceneFileState =
  | { status: 'missing' }
  | { status: 'ok'; mark: string }
  | { status: 'error'; error: string };

/** Distinguishes a truly absent file (ENOENT) from an unreadable/errored file so errors fail closed instead of overwriting. */
export const readSceneFileState = (file: string): SceneFileState => {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { status: 'error', error: 'no es un archivo regular' };
    const h = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 24);
    return { status: 'ok', mark: `sha256:${h}:${st.size}` };
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'error', error: String(err?.code || err?.message || 'error de lectura') };
  }
};

/** Content SHA-256 fingerprint of a scene file: another file with the same size and mtime is still another scene. */
export const sceneFileMark = (file: string): string => {
  const st = readSceneFileState(file);
  return st.status === 'ok' ? st.mark : '';
};
/** Content fingerprint of the image+video prompts reviewed by Gemini for a scene. */
export const shotPromptMark = (shot: { imagePrompt?: string; videoPrompt?: string; image?: string; motion?: string }): string =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify([cleanFlowPrompt(shot.imagePrompt ?? shot.image ?? ''), cleanFlowPrompt(shot.videoPrompt ?? shot.motion ?? '')]))
    .digest('hex')
    .slice(0, 16);
/**
 * A short's scene asked for as a wide picture: Vids makes no other kind, and the montage cuts it to a vertical one.
 * Its script says «Vertical 9:16…», which would be two opposite orders in one, and a fault in the review.
 */
export const wideSceneOrder = (text: string): string => {
  const out = String(text || '')
    .replace(/\b(?:(?:vertical|portrait)[\s,-]*)?\b9\s*[:x]\s*16\b(?:[\s,-]*(?:vertical|portrait))?(?:\s+(?:format|framing|aspect ratio))?[\s,]*/gi, '')
    .trim();
  return out.charAt(0).toUpperCase() + out.slice(1);
};
export interface PovRunSpec {
  /**
   * The new scenes of any other short (12/28/2026): seen by a camera and not by somebody's eyes, so there is no
   * reference of their hands; a scene that cannot be made is left out and told, and the rest go on.
   */
  own?: { label: string; about: string };
  /** The trailer ("<docId>~3"): its state and its Vids document are its own */
  tid: string;
  docId: string;
  engine: 'FLOW' | 'GEMINI' | 'VIDS';
  /** True ONLY when VIDS is auto-paused due to daily quota exhaustion, allowing free GEMINI (0 cr) to run people scenes. */
  vidsQuotaExhausted?: boolean;
  /** True ONLY when the head Cola slot was explicitly manually rerouted to FLOW while VIDS daily quota is exhausted (Lower Priority 0 cr first / Omni <= 24 cr cap). */
  manualFlowPeopleOverride?: boolean;
  /** Folder of the shots (the documentary's 07_Viral_Clips/Trailer3_POV) */
  outDir: string;
  /** JSON file where the shots' state is kept between montages */
  stateFile: string;
  /** English: the reference picture of the person's own hands, sleeves and clothes, seen from their eyes */
  refPrompt: string;
  /** English: who the person is (for the review) */
  person: string;
  shots: PovShotOrder[];
  progress: (step: string, pct: number) => void;
  cancelled: () => boolean;
}
// (its length is not part of it: a shot already made is kept while it is long enough for the montage)
const povKey = (shot: PovShotOrder, engine: string) => `${engine}|${cleanFlowPrompt(shot.imagePrompt)}|${cleanFlowPrompt(shot.videoPrompt)}`;
const povRefKey = (refPrompt: string) => `v2|${refPrompt}`;
/** A shot already made is kept while it is long enough (a new voice moves the cuts a little); a shorter one is made again
 *  with its new length. (Gemini makes its own length: there a shot already made always stays) */
const isPovShotKept = (st: any, shot: PovShotOrder, engine: string, videoFile: string): boolean =>
  Boolean(st?.key === povKey(shot, engine) && st.done && fs.existsSync(videoFile) && (engine !== 'VIDS' || (Number(st.seconds) || 0) >= Math.min(shot.seconds, 15) - 1.4));

/**
 * What a run of these shots reads of the files its folder already has: the video of each shot that is kept and, when
 * one is still to be made, the reference and the opening frame it already had. Whatever else is left there (another
 * script's shots, a half-made «.nuevo.mp4») is not of this run.
 */
export function povFilesInUse(spec: Pick<PovRunSpec, 'engine' | 'outDir' | 'stateFile' | 'refPrompt' | 'shots'>): string[] {
  let state: any = {};
  try {
    state = JSON.parse(fs.readFileSync(spec.stateFile, 'utf8')) || {};
  } catch {}
  const refFile = path.join(spec.outDir, 'POV_Referencia.jpg');
  // (another person: everything is made again)
  if (state.refPrompt !== povRefKey(spec.refPrompt) || !fs.existsSync(refFile)) return [];
  const files = new Set<string>();
  for (const shot of spec.shots) {
    const st = state.shots?.[String(shot.n)];
    const base = path.join(spec.outDir, `POV_${pad(shot.n)}`);
    if (isPovShotKept(st, shot, spec.engine, `${base}.mp4`)) files.add(`${base}.mp4`);
    else {
      files.add(refFile);
      if (st?.imagePrompt === cleanFlowPrompt(shot.imagePrompt)) files.add(`${base}_Imagen.jpg`);
    }
  }
  return [...files];
}
export type PovRunResult =
  | { ok: true; files: Record<number, string>; warnings?: string[]; flowCreditsSpent?: number }
  | { ok: false; error: string; flowCreditsSpent?: number };

export interface GeminiProdDeps {
  dataDir: string;
  port: number;
  readDocumentaries: () => any[];
  resolveDocFolder: (doc: any) => string;
  enqueueGeminiOrder: (cmd: Record<string, any>) => void;
  dropGeminiOrder: (commandId: string) => void;
  extensionSeenAgoMs: () => number | null;
  ffmpegPath: () => string;
  /** When the extension took an order of the queue (0 = not taken yet) */
  orderClaimedAt?: (commandId: string) => number;
  /**
   * 12/17/2026: points the clip at the video just saved (videoSavedFileName, videoSavedAt; the server's own write), so
   * the documentary does not wait for a tab with Etapa 6 visible to link it.
   */
  linkClipVideo?: (docId: string, root: string, clipNumber: number, fileName: string) => void;
  /**
   * 12/22/2026: one documentary for READING ONLY, without copying anything (the store's own frozen object: writing
   * to it throws). The status the panel asks for every 4 seconds read the 25 documentaries (a parse of 13 MB) to look
   * at one. The same documentaries as the full read: one that is deleted or cannot be read is null. Without it the
   * full read is used, as before.
   */
  peekDocumentary?: (docId: string) => any | null;
  /** No production is running any more (the last job just stopped, ended or failed). */
  onProductionIdle?: () => void;
  /** How many Gemini tabs the Mac can have open right now */
  geminiTabsNow?: () => number;
  /** Was this request made on the Mac itself, by its own page or a local tool? (review-file answers nobody else) */
  isLocalCaller?: (req: any) => boolean;
  /** Strictly direct localhost socket (never tunnel or proxy): required by POST /api/gemini-prod/audit-prompt. */
  isDirectLocalRequest?: (req: any) => boolean;
  /** Safe local directory roots allowed for attachPaths in POST /api/gemini-prod/audit-prompt. */
  auditAttachRoots?: string[];
  /** External Gemini web busy reason (e.g. Viral Clips shortReview or whole-documentary review). */
  externalGeminiBusyReason?: () => string;
  /** External Google Vids busy reason (e.g. another documentary or trailer using Vids). */
  externalVidsBusyReason?: () => string;
  /** Synchronous reservation lock for the single Google Vids lane (acquired BEFORE preparing images). */
  acquireVidsLane?: (
    owner: string,
    opts?: { isAlive?: () => boolean; ownerPid?: number }
  ) => { ok: boolean; busyReason?: string; release?: () => void };
  /** External Google Flow busy reason (single-lane reservation across documentary FLOW_AUTO and short own-scenes). */
  externalFlowBusyReason?: () => string;
  /** Synchronous reservation lock for the single Google Flow lane (`:9223`). */
  acquireFlowLane?: (
    owner: string,
    opts?: { isAlive?: () => boolean; ownerPid?: number }
  ) => { ok: boolean; busyReason?: string; release?: () => void };
  /** Close the Chrome dedicated to Flow when nobody uses it: only the owner's Mac says so, never a test server. */
  closeIdleFlowChrome?: boolean;
  /** Optional injectable Flow driver factory for short own-scenes tests (defaults to FlowCdpDriver.open). */
  openOwnFlowDriver?: (dataDir: string, opts: { keepBehind: boolean }) => Promise<FlowCdpDriver>;
  /** Path to `reparto-vias-activo` switch (defaults to DEFAULT_THREE_LANE_SWITCH_PATH). */
  threeLaneSwitchPath?: string;
  /** Synchronous reservation lock for the Gemini web media lane (IMAGE/VIDEO generation). */
  acquireGeminiLane?: (
    owner: string,
    opts?: { isAlive?: () => boolean; ownerPid?: number }
  ) => { ok: boolean; busyReason?: string; release?: () => void };
  /** Minimum spacing in ms between consecutive Gemini web dispatches (5000 ms in prod, 0 in tests). */
  geminiOrderGapMs?: number;
  /** Adaptive Google Vids concurrency limit (2 -> 3 on clean streak, drops to 1 on first failure/warning). */
  vidsConcurrencyLimit?: () => number;
  /** Report a clean Vids clip completion (may promote concurrency 2 -> 3). */
  noteVidsSuccess?: () => void;
  /** Report any Vids failure, warning, timeout, refusal, or rate limit (immediately drops concurrency to 1). */
  noteVidsIssue?: (reason: string) => void;
  /** Hoja 1 (Entrega B): write-ahead recovery + automatic 0 cr free-lane failover bridge (opt-in via reparto-vias-activo). */
  threeLaneBridge?: ThreeLaneLiveBridge;
  /** Optional test/override executor for a single 0 cr Flow Lower Priority documentary clip failover. */
  runFlowLowerPriorityDocClip?: (input: {
    docId: string;
    docTitle: string;
    clipNumber: number;
    prompt: string;
    imagePath: string;
    durationSec: number;
    aspectRatio: '16:9' | '9:16';
    shouldStop: () => boolean;
  }) => Promise<{ ok: boolean; dataUrl?: string; error?: string; limit?: boolean; contentRefused?: boolean }>;
}

export const AUDIT_PROMPT_MAX_ATTACHMENTS = 4;
export const AUDIT_PROMPT_ALLOWED_EXT_RE = /\.(?:mp4|jpe?g|png|webp)$/i;

/** Default safe local roots where POST /api/gemini-prod/audit-prompt may read attached clips or frames. */
export function defaultAuditAttachRoots(extraRoots: string[] = []): string[] {
  const home = os.homedir();
  return [
    path.join(process.cwd(), 'Videos'),
    path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', '0YouTube'),
    path.join(home, 'Library', 'Application Support', 'HuellasMaster', 'format-explorer'),
    path.join(home, 'claude', 'fallos-clips'),
    path.join(home, '.gemini', 'antigravity', 'brain'),
    os.tmpdir(),
    '/tmp',
    ...extraRoots,
  ].filter(Boolean);
}

/** Validates attachPaths for POST /api/gemini-prod/audit-prompt using fs.realpathSync against safe local roots. */
export function validateAuditAttachPaths(
  rawPaths: unknown,
  allowedRoots: string[] = defaultAuditAttachRoots()
): { ok: boolean; paths?: string[]; error?: string } {
  if (rawPaths === undefined || rawPaths === null) return { ok: true, paths: [] };
  if (!Array.isArray(rawPaths)) return { ok: false, error: 'attachPaths debe ser un arreglo de rutas locales.' };
  if (rawPaths.length > AUDIT_PROMPT_MAX_ATTACHMENTS) {
    return { ok: false, error: `Máximo ${AUDIT_PROMPT_MAX_ATTACHMENTS} archivos adjuntos por pedido.` };
  }
  const realRoots: string[] = [];
  for (const r of allowedRoots) {
    try {
      const rr = fs.realpathSync(String(r || ''));
      if (rr && !realRoots.includes(rr)) realRoots.push(rr);
    } catch {}
  }
  const resolved: string[] = [];
  for (const item of rawPaths) {
    const raw = String(item || '').trim();
    if (!raw || !path.isAbsolute(raw)) {
      return { ok: false, error: 'Cada ruta en attachPaths debe ser absoluta.' };
    }
    if (!AUDIT_PROMPT_ALLOWED_EXT_RE.test(raw)) {
      return { ok: false, error: `Extensión no permitida en attachPaths: ${path.basename(raw)} (solo .mp4, .jpg, .jpeg, .png, .webp).` };
    }
    let realFile: string;
    try {
      realFile = fs.realpathSync(raw);
    } catch {
      return { ok: false, error: `No se encontró el archivo adjunto: ${path.basename(raw)}.` };
    }
    if (!AUDIT_PROMPT_ALLOWED_EXT_RE.test(realFile)) {
      return { ok: false, error: `Extensión real no permitida en attachPaths: ${path.basename(realFile)}.` };
    }
    try {
      if (!fs.statSync(realFile).isFile()) {
        return { ok: false, error: `La ruta adjunta no es un archivo regular: ${path.basename(realFile)}.` };
      }
    } catch {
      return { ok: false, error: `No se pudo leer el archivo adjunto: ${path.basename(realFile)}.` };
    }
    const insideAllowed = realRoots.some((root) => {
      const rel = path.relative(root, realFile);
      return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
    if (!insideAllowed) {
      return { ok: false, error: `Ruta fuera de las carpetas locales permitidas: ${path.basename(realFile)}.` };
    }
    resolved.push(realFile);
  }
  return { ok: true, paths: resolved };
}

/** Stage number of the review questions (text answers come back through /api/gemini-web/remote-stage-result). */
export const GEMINI_PROD_REVIEW_STAGE = 992;
/** Stage number of the image / video orders (their files come back through /api/gemini-prod/order-result). */
export const GEMINI_PROD_MEDIA_STAGE = 991;

const IMAGE_TIMEOUT_MS = 8 * 60 * 1000;
const VIDEO_TIMEOUT_MS = 15 * 60 * 1000;
/** A clip in Google Vids: ~70 s to make it, plus the upload, the settings and a 10-40 MB download. */
const VIDS_TIMEOUT_MS = 12 * 60 * 1000;
const REVIEW_TIMEOUT_MS = 7 * 60 * 1000;
const MAX_IMAGE_ATTEMPTS = 2;
const MAX_VIDEO_ATTEMPTS = 3;
/** Pictures checked per clip in a run (the user's cap, 12/18/2026): the second one still wrong goes on to its video. */
const MAX_IMAGE_CHECKS = 2;
const IMAGE_REVIEW_TIMEOUT_MS = 5 * 60 * 1000;
/** A camera turn whose ending picture («Image NN_END») never came, in a documentary that is asked for turns (12/24/2026). */
const turnWithoutEnding = (doc: any, c: any): boolean =>
  asksForCameraTurns(doc, isCinemaDirectionV2Doc(doc?.promptConfig)) && !c.isStaticBroll && !isPortalClip(c) && !isFramePairClip(c) && Boolean(cameraTurnOfText(c.videoPrompt));
const NO_ENDING = 'pide un giro de cámara y no trae su imagen final («Image NN_END»): no se hace hasta tenerla.';
const IDLE_TURN = 'es un giro alrededor de alguien que no hace nada, y saldría como una estatua: no se hace hasta que Gemini vuelva a escribir la escena con una acción que no pare.';
/** Why a camera turn waits for its text, or '' when it can be made. */
const turnWaits = (doc: any, c: any): string => (turnWithoutEnding(doc, c) ? NO_ENDING : turnOfSomebodyIdle(c) ? IDLE_TURN : '');
// What the user learned on the Video 35 test (12/15/2026): objects change, vanish or multiply, above all the ones a
// person handles. Every video order carries this.
const VIDEO_STABILITY_RULES =
  'Object permanence: no object appears, disappears, changes shape, melts, bends or duplicates at any moment; every object keeps its exact shape, size, position and number from the first frame to the last. Nothing changes state during the clip: ignore any instruction to unfurl, raise, open, close, light, fill, pour or reveal something — show it already in its final state from the first frame (sails already fully set and filled with wind, chests already open, cups already full, fires already burning); only the camera, water, smoke, light and people move. A person never lifts, pours, opens or waves an object: when the action involves one (a bottle, a cup, a document, a tool), the hand rests on it and lets go, and the object never moves. Keep exactly the number of people described and their described posture; everyone visible in the opening frame stays fully visible for the whole clip — nobody walks or climbs out of the frame, is hidden behind something or vanishes, and nobody new enters; add no tables, chairs or furniture the prompt does not mention. Camera: stay inside the framing of the opening frame — no pan, sideways tracking, crane or pull-back that reveals areas not visible in the opening frame, even if the prompt asks for one (objects melt or vanish there); use a completely static locked-off camera that never moves or zooms instead (a very slow, subtle dolly-in of only a few centimeters only when no group of people is in the frame: with a group, a camera move makes new people appear). The camera never zooms in and then back out. Hands keep five fingers. No on-screen text, captions or subtitles.';
const LIMIT_RE =
  /\b(limits?|limited|quota|too many requests|a lot of requests|try again (?:later|tomorrow)|reached your|l[ií]mites?|demasiadas solicitudes|muchas solicitudes|vuelve a intentarlo (?:m[aá]s tarde|ma[nñ]ana))\b|\(1155\)/i;
export const CONTENT_REFUSAL_RE =
  /goes against (?:our )?(?:terms|policies|guidelines)|against (?:our )?(?:terms|policies|guidelines)|violates?\b|try asking something else|try (?:a different|another) prompt|va contra (?:nuestras )?(?:condiciones|pol[ií]ticas)|prominent people|safety (?:policy|guidelines|filter)/i;

export function isContentRefusalError(raw: unknown): boolean {
  return CONTENT_REFUSAL_RE.test(String(raw || ''));
}

export function isContentRefusalOutcome(out: { contentRefused?: boolean; error?: unknown } | null | undefined): boolean {
  return Boolean(out?.contentRefused || isContentRefusalError(out?.error));
}
// Gemini makes one video at a time: an order sent while an earlier one still runs (after a stop or a timeout) is
// refused with this; it is waited out, never taken for the usage limit
const ONE_AT_A_TIME_RE = /one video at a time|un v[ií]deo a la vez|already (?:generating|creating) a video|ya (?:est[aá]s|estoy) (?:generando|creando) un v[ií]deo/i;
const GEMINI_ERROR_RE = /encountering an error|something went wrong|algo sali[oó] mal|se produjo un error|try something else|having (?:a hard time|trouble)/i;

const pad = (n: number) => String(n).padStart(2, '0');

// «four barefoot sailors» → «Exactly four barefoot sailors, no more and no fewer.» (Video 35, clip 3: 3 men at a table
// instead of 4 sitting on the deck)
const PEOPLE_COUNT_RE =
  /\b(two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+((?:[a-z-]+\s+){0,2}(?:sailors?|seamen|men|women|people|persons|soldiers|officers|workers|children|kids|figures|passengers|guards|priests|monks|merchants|slaves|crew(?:men)?|rowers|oarsmen|fishermen|nobles|noblemen|ladies|servants|prisoners|riders|horsemen))\b/gi;
function exactCountLine(text: string): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const m of String(text || '').matchAll(PEOPLE_COUNT_RE)) {
    const phrase = `${m[1]} ${m[2]}`.toLowerCase();
    if (seen.has(phrase)) continue;
    seen.add(phrase);
    parts.push(`exactly ${phrase}, no more and no fewer`);
  }
  return parts.length ? ` Count check: ${parts.slice(0, 3).join('; ')}.` : '';
}

/** Flow-only bits of a prompt that Gemini must not see: [tags], "fix the name", the "Image 01:" / "Clip 01 (…):" label. */
export function cleanFlowPrompt(raw: string): string {
  return String(raw || '')
    .replace(/\[[^\]]{0,400}\]/g, ' ')
    .replace(/\bfix the name\b\.?/gi, ' ')
    .replace(/^\s*(?:image|imagen)\s*0*\d+\s*:\s*/i, '')
    .replace(/^\s*clip\s*0*\d+\s*(?:\([^)]*\))?\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const TAG_RE = /@([A-Za-z0-9][A-Za-z0-9_]*)/g;
export function tagsInPrompt(raw: string): string[] {
  const out: string[] = [];
  for (const m of String(raw || '').matchAll(TAG_RE)) {
    const t = `@${m[1]}`;
    if (!out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out;
}
const humanName = (tag: string) => tag.replace(/^@/, '').replace(/_/g, ' ').trim();

// A clip redone outside the job (by hand, in Flow or Vids): its old states and review no longer describe the folder
// (also under the same name: the file changed after this job last looked at it)
function staleState(st: ClipJobState | undefined, clipsDir: string, files: string[], n: number): boolean {
  if (!st) return false;
  const v = clipVideoOf(files, n);
  if (!v) return false;
  const known = st.review?.videoFile || st.videoFile || '';
  if (v !== known) return true;
  try {
    const seenAt = Math.max(Number(st.review?.at) || 0, Number(st.updatedAt) || 0);
    return Boolean(seenAt) && fs.statSync(path.join(clipsDir, v)).mtimeMs > seenAt + 2 * 60 * 1000;
  } catch {
    return false;
  }
}

function slugFor(clip: any): string {
  const base = cleanFlowPrompt(clip?.imagePrompt || clip?.videoPrompt || '')
    // the stage's opening formula says nothing of the scene («Create an image in 16-9 horizontal aspect ratio the Havana…»)
    .replace(/^(?:create|generate) an? (?:image|video) in 16[-:]9 (?:horizontal )?(?:aspect ratio)?\s*(?:across \d+ seconds\s*)?(?:showing\s+|of\s+)?(?:the\s+)?/i, '')
    .replace(/^create (?:an? )?(?:cinematic )?(?:\d+-second )?(?:image|video) (?:of|showing)\s+/i, '')
    .replace(/@/g, '');
  const words = base
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !/^(a|an|the|of|in|at|on|with|and)$/i.test(w))
    .slice(0, 4);
  return (words.join('_') || 'Clip').slice(0, 36);
}

function clipSeconds(clip: any, fallback: number): number {
  const m = String(clip?.timeRange || '').match(/(\d+):(\d{2})\s*-\s*(\d+):(\d{2})/);
  if (m) {
    const d = Number(m[3]) * 60 + Number(m[4]) - (Number(m[1]) * 60 + Number(m[2]));
    if (d >= 2 && d <= 30) return d;
  }
  return Number(clip?.durationSeconds) || fallback;
}

const isHiddenEntry = (e: string) => e.startsWith('.') || /\.(tmp|part|partial|crdownload)$/i.test(e);

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((e) => !isHiddenEntry(e));
  } catch {
    return [];
  }
}
function initialImageOf(files: string[], n: number): string {
  const re = new RegExp(`^0*${n}_Imagen_Inicial_.*\\.(png|jpe?g|webp)$`, 'i');
  const hits = files.filter((f) => re.test(f));
  // ours first (a Flow picture left over is only used when there is no Gemini one)
  return hits.find((f) => /_Imagen_Inicial_Gemini_/i.test(f)) || hits[0] || '';
}
function clipVideoOf(files: string[], n: number): string {
  const re = new RegExp(`^(?:(?:clip|broll|b[\\-_]?roll|video|scene|escena)[_\\-\\s.]*)?0*${n}[_\\-\\s.(].*\\.(mp4|webm|mov)$`, 'i');
  return files.find((f) => re.test(f)) || '';
}
function clipVideosOf(files: string[], n: number): string[] {
  const re = new RegExp(`^(?:(?:clip|broll|b[\\-_]?roll|video|scene|escena)[_\\-\\s.]*)?0*${n}[_\\-\\s.(].*\\.(mp4|webm|mov)$`, 'i');
  return files.filter((f) => re.test(f));
}
/** Moves a file out of the documentary's folder; true only when it is no longer there. */
function moveOut(from: string, toDir: string): boolean {
  try {
    fs.mkdirSync(toDir, { recursive: true });
    const to = path.join(toDir, `${Date.now()}_${path.basename(from)}`);
    try {
      fs.renameSync(from, to);
    } catch (e: any) {
      if (e && e.code === 'EXDEV') {
        fs.copyFileSync(from, to);
        fs.unlinkSync(from);
      } else throw e;
    }
  } catch (e) {
    console.warn('[GeminiProd] No se pudo apartar', from, e);
  }
  return !fs.existsSync(from);
}
/** Keeps a copy of a file in `toDir` (for comparing) and leaves the file where it is; true when the copy was made. */
export function keepCopyOut(from: string, toDir: string): boolean {
  try {
    fs.mkdirSync(toDir, { recursive: true });
    fs.copyFileSync(from, path.join(toDir, `${Date.now()}_${path.basename(from)}`));
    return true;
  } catch (e) {
    console.warn('[GeminiProd] No se pudo copiar', from, e);
    return false;
  }
}
/** The marker for a video that will be replaced: its name and mtime now. */
export function replaceMarkerFor(clipsDir: string, file: string): { file: string; mtimeMs: number } | undefined {
  try {
    return { file, mtimeMs: fs.statSync(path.join(clipsDir, file)).mtimeMs };
  } catch {
    return undefined;
  }
}
/** True while `file` is still the very video the marker says must be replaced (same name, same mtime). */
export function isPendingReplace(marker: { file: string; mtimeMs: number } | undefined, clipsDir: string, file: string): boolean {
  if (!marker || !file || marker.file !== file) return false;
  try {
    return fs.statSync(path.join(clipsDir, file)).mtimeMs === marker.mtimeMs;
  } catch {
    return false;
  }
}
/** A data URL that really holds an MP4 (or a picture) of a sensible size. */
function checkMedia(dataUrl: string, kind: 'video' | 'image'): string {
  const parsed = parseBase64DataUrl(dataUrl);
  if (!parsed) return 'el archivo llegó vacío';
  const head = Buffer.from(parsed.base64.slice(0, 64), 'base64');
  if (kind === 'video') {
    if (parsed.base64.length < 200_000) return 'el video llegó demasiado pequeño';
    if (head.slice(4, 8).toString('latin1') !== 'ftyp') return 'lo que llegó no es un MP4';
  } else {
    if (parsed.base64.length < 20_000) return 'la imagen llegó demasiado pequeña';
    const isJpeg = head[0] === 0xff && head[1] === 0xd8;
    const isPng = head.slice(1, 4).toString('latin1') === 'PNG';
    const isWebp = head.slice(8, 12).toString('latin1') === 'WEBP';
    if (!isJpeg && !isPng && !isWebp) return 'lo que llegó no es una imagen';
  }
  return '';
}

function referenceFileOf(files: string[], tag: string): string {
  const bare = tag.replace(/^@/, '').toLowerCase();
  const stem = (f: string) => f.replace(/\.[^.]+$/, '').toLowerCase();
  return (
    files.find((f) => /\.(png|jpe?g|webp)$/i.test(f) && (stem(f) === `@${bare}` || stem(f) === bare || stem(f) === `ref_${bare}`)) || ''
  );
}

export function parseReview(text: string): {
  verdict: Verdict;
  cause: 'imagen' | 'video' | '';
  objects: string;
  people: string;
  summary: string;
  fix: string;
} {
  const t = String(text || '');
  const last = (re: RegExp) => {
    const all = Array.from(t.matchAll(re));
    return all.length ? all[all.length - 1] : null;
  };
  const v = last(/VEREDICTO[*_\s]*:[*_\s]*(✅|⚠️|⚠|❌)/g);
  const verdict: Verdict = v ? (v[1] === '✅' ? 'ok' : v[1] === '❌' ? 'bad' : 'warn') : /❌/.test(t.slice(-400)) ? 'bad' : 'warn';
  const c = last(/CAUSA[*_\s]*:[*_\s]*(imagen|video|ninguna|Imagen|Video|Ninguna|IMAGEN|VIDEO|NINGUNA)/g);
  const cause = c ? (c[1].toLowerCase() === 'imagen' ? 'imagen' : c[1].toLowerCase() === 'video' ? 'video' : '') : '';
  const o = last(/Objetos[\s*_]*:[\s*_]*([^\n]{0,900})/gi);
  const pe = last(/Personas[\s*_]*:[\s*_]*([^\n]{0,500})/gi);
  const fixLine = last(/ARREGLO[\s*_]*:[\s*_]*([^\n]{0,500})/gi);
  const rawFix = fixLine ? fixLine[1].replace(/[*_]+$/g, '').trim() : '';
  const fix = rawFix && !/^(?:ningun[oa]?|nada|none|n\/a|sin cambios|—|-|\.+)\.?$/i.test(rawFix) ? rawFix : '';
  const summaryLine = last(/RESUMEN[\s*_]*:[\s*_]*([^\n]{0,500})/gi);
  return {
    verdict,
    cause,
    objects: o ? o[1].trim() : '',
    people: pe ? pe[1].trim() : '',
    summary: summaryLine ? summaryLine[1].trim() : t.replace(/\s+/g, ' ').trim().slice(0, 400),
    fix,
  };
}

// ---------------------------------------------------------------- the check of the initial image (12/18/2026)
/** The content of a picture (its name and mtime change when a video is saved from it: the same picture is put back). */
export function fileHash(file: string): string {
  try {
    return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

/**
 * The parts of a prompt that ask for something NOT to be seen («there is no scoop, bucket or bailer in the boat»,
 * «Nobody throws or scoops water»): whole sentences when short, else only their clauses with a «no» (Video 35,
 * clip 92: the bailer's clause sat at the end of a 900-character sentence). Sound and the prompt's own boilerplate
 * («no music», «no text») are left out.
 */
const NEGATION_RE = /\b(no|not|never|without|nobody|no one|nothing|none|avoid|cannot|don['’]t|doesn['’]t|can['’]t|won['’]t|isn['’]t|aren['’]t|do not|sin|ningún|ninguna|nadie|nunca)\b/i;
const NOT_A_PICTURE_RE = /\b(voice|speech|speaking|music|sound|audio|dialogue|narration|CGI|8k|resolution|aspect ratio|fix the name|jump back|restart|shot changes?|cuts?|loop|zoom(?:s|ing)?|morphs?)\b/i;
export function negativePhrases(...texts: string[]): string[] {
  const out: string[] = [];
  const add = (raw: string) => {
    const t = raw.replace(/@/g, '').replace(/\s+/g, ' ').replace(/^[,;\s]+|[,;\s]+$/g, '').trim();
    if (t.length < 8 || !NEGATION_RE.test(t) || NOT_A_PICTURE_RE.test(t)) return;
    // what we add to every prompt ourselves says nothing about this scene
    if (/^(?:no (?:on-screen )?text|no modern objects|no tables, chairs|landscape 16:9)\b/i.test(t)) return;
    const short = t.length > 200 ? `${t.slice(0, 197)}…` : t;
    if (!out.some((x) => x.toLowerCase() === short.toLowerCase())) out.push(short);
  };
  for (const raw of texts) {
    for (const sentence of String(raw || '').split(/(?<=[.;!?])\s+|\n+/)) {
      if (out.length >= 8) return out;
      if (sentence.length <= 200) add(sentence);
      else for (const clause of sentence.split(/,\s+/)) if (out.length < 8) add(clause);
    }
  }
  return out;
}

export function parseImageReview(text: string): { verdict: Verdict; summary: string; fix: string; mustSee: string; mustNot: string } {
  const r = parseReview(text);
  const t = String(text || '');
  const last = (re: RegExp) => {
    const all = Array.from(t.matchAll(re));
    return all.length ? all[all.length - 1] : null;
  };
  // «Debe verse:» at the start of its line (never the end of «No debe verse:»), also numbered, as a heading or in bold;
  // its text on the same line or on the next one
  const ms = last(/(?:^|\n)[\s*_>•#-]*(?:\d+[.)]\s*)?[*_]*Debe verse[ \t*_]*:[ \t*_]*([^\n]{0,600})(?:\n([^\n]{0,600}))?/gi);
  const mn = last(/(?:^|\n)[\s*_>•#-]*(?:\d+[.)]\s*)?[*_]*No debe verse[ \t*_]*:[ \t*_]*([^\n]{0,600})(?:\n([^\n]{0,600}))?/gi);
  const value = (m: RegExpMatchArray | null) => {
    if (!m) return '';
    const own = m[1].replace(/[*_]+$/g, '').trim();
    if (own) return own;
    const next = String(m[2] || '');
    // the next line is the other list (or the verdict), not this one's text
    if (/^[\s*_>•#-]*(?:\d+[.)]\s*)?[*_]*(?:No debe verse|Debe verse|ARREGLO|RESUMEN|VEREDICTO|CAUSA)\b/i.test(next)) return '';
    return next.replace(/^[\s*_>•-]+|[*_]+$/g, '').trim();
  };
  return { verdict: r.verdict, summary: r.summary, fix: r.fix, mustSee: value(ms), mustNot: value(mn) };
}

/**
 * The question for the check of an initial image: Gemini takes a short list out of the prompts (what must be seen,
 * what must not) and checks the picture against it, plus text and watermarks, anachronisms, the likeness to the
 * references, the number of people and the hands. Its answer ends like the clip review (RESUMEN / VEREDICTO / CAUSA).
 */
export function imageReviewPrompt(o: {
  what: string;
  imagePrompt: string;
  videoPrompt: string;
  /** what each attached reference shows, in order (images 2, 3…) */
  refNames: string[];
  /** some of them are the sheets of characters: what counts is who they are, not what they wear there */
  people?: boolean;
  extraChecks?: string[];
}): string {
  const plain = (x: string) => cleanFlowPrompt(x).replace(TAG_RE, (_m, name) => humanName(`@${name}`));
  const imagePrompt = plain(o.imagePrompt);
  const videoPrompt = cameraWithoutTripod(plain(o.videoPrompt));
  const negatives = negativePhrases(imagePrompt, videoPrompt);
  const checks = [
    'Todo lo de «Debe verse» está en la imagen, con el número exacto de personas que el prompt de imagen pide para este primer fotograma.',
    'Nada de «No debe verse» aparece: ni un objeto en la mano de alguien, ni una acción que el video pide que todavía no haya empezado o que prohíbe.',
    'No hay texto, letras, números, subtítulos, logotipos ni marcas de agua en ninguna parte de la imagen, salvo el texto que el prompt de imagen pida expresamente (un letrero, una carta, una fecha).',
    'No hay anacronismos: ropa, objetos, armas, barcos, vehículos o edificios de otra época que la de los prompts.',
    ...(o.refNames.length
      ? [
          o.people
            ? 'Cada persona que tiene imagen de referencia es ESA misma persona: la misma cara, tono de piel, edad, pelo o peluca, barba y complexión. Si parece otra, es un ❌. La ropa y lo que lleva son los del prompt, no los de la referencia, y una referencia con seis vistas es una sola persona. Si el prompt no pide que se le vea la cara (solo sus manos, de espaldas, a contraluz, de lejos), compara lo que se vea de esa persona: que no se le vea la cara no es un fallo. Los objetos y los lugares se parecen a la suya en la forma y los detalles.'
            : 'Cada persona, objeto o lugar que tiene imagen de referencia se parece a ella: cara, edad, pelo, ropa y complexión de las personas; forma y detalles de los objetos; arquitectura de los lugares.',
        ]
      : []),
    'Manos con cinco dedos, cuerpos y caras sin deformar, nada duplicado ni fundido.',
    'Si hay varias personas en escena, no hay gemelos ni clones: dos personajes distintos no repiten exactamente la misma cara, barba, peinado o ropa casi idéntica (salvo uniforme idéntico pedido expresamente).',
    'Coherencia de iluminación, hora del día y realismo histórico: la luz y el cielo coinciden con el prompt en ambos sentidos — (a) solo como aviso por ahora, señala si aparece vela, farol, lámpara de aceite o antorcha encendida como luz de ambiente para alumbrar (llama visible, brasa o halo cálido) en escena diurna, soleada o con ventana luminosa de día (vela/lámpara apagada o «unlit» = OK; fuego que pertenece a la acción como forja, hoguera, cañonazo, incendio o barco ardiendo = OK; noche explícita o interior sin ventanas como calabozo, bodega o sótano = OK), y (b) nada de luz de día entrando por una ventana en una escena nocturna a la luz de velas — y sin explosiones ni bolas de fuego modernas irreales.',
    ...(o.extraChecks || []),
  ];
  return [
    videoPrompt
      ? `Revisa la imagen adjunta ANTES de animarla: es ${o.what}. Se creó con el prompt de imagen de abajo y después se animará con el prompt de video, así que tiene que poder empezar ese video.`
      : `Revisa la imagen adjunta ANTES de usarla: es ${o.what}. Se creó con el prompt de imagen de abajo.`,
    `Adjuntos, en este orden: la imagen inicial${
      o.refNames.length ? ` y las imágenes de referencia de: ${o.refNames.map((name, i) => `${i + 2} = ${name}`).join('; ')}` : ''
    }.`,
    `Prompt de la imagen: «${imagePrompt}»`,
    ...(videoPrompt ? [`Prompt del video (lo que pasará después): «${videoPrompt}»`] : []),
    ...(negatives.length ? [`Frases de los prompts que piden que algo NO se vea o no pase: ${negatives.map((n) => `«${n}»`).join('; ')}.`] : []),
    'Primero escribe dos líneas sacadas de los prompts, cortas y concretas:',
    'Debe verse: las personas (con su número), los objetos y el lugar que el primer fotograma tiene que mostrar.',
    videoPrompt
      ? 'No debe verse: lo que los prompts prohíben y lo que el video pide que todavía no esté ni haya pasado.'
      : 'No debe verse: lo que el prompt prohíbe.',
    `Después comprueba la imagen punto por punto: ${checks.map((c, i) => `${i + 1}) ${c}`).join(' ')}`,
    'Termina con estas cuatro líneas exactas, en este orden y al final de todo:',
    'ARREGLO: si hay que rehacerla (❌ o ⚠️), una instrucción concreta y breve de qué corregir al regenerar (clones, luz, objeto, pose); si es ✅, escribe «ninguno».',
    'RESUMEN: una frase con lo más importante (si falla, qué falla).',
    'VEREDICTO: ✅ si la imagen sirve, ⚠️ si hay un detalle menor que no estropea el clip, ❌ si hay que rehacerla.',
    'CAUSA: imagen si hay que rehacerla, ninguna si sirve.',
  ].join('\n');
}

export function reviewPromptFor(
  clip: any,
  frameTimes: number[],
  opts: {
    durationSec?: number;
    contactSheet?: boolean;
    localNotes?: string[];
    continuityRefs?: Array<{ tag: string; category?: string }>;
  } = {}
): string {
  const secs = Math.max(1, Math.round(Number(opts.durationSec) || clipSeconds(clip, 10)));
  const useSheet = Boolean(opts.contactSheet || frameTimes.length >= 9);
  const attachDesc = frameTimes.length
    ? useSheet
      ? ` y 1 hoja de contacto 4×4 (${frameTimes.length} fotogramas de izquierda a derecha y de arriba abajo en los segundos ${frameTimes.map((t) => t.toFixed(1)).join(', ')})`
      : ` y ${frameTimes.length} fotogramas sacados del video en los segundos ${frameTimes.map((t) => t.toFixed(1)).join(', ')}`
    : '';
  const hasStrip = Boolean(opts.continuityRefs && opts.continuityRefs.length > 0);
  const stripDesc = hasStrip ? ' y 1 tira de fichas de referencia' : '';
  const basePrompt = [
    `Revisa el video adjunto (un solo clip de ${secs} segundos para un documental histórico) contra el prompt con el que se creó.`,
    `Adjuntos, en este orden: el video, su imagen inicial${attachDesc}${stripDesc}.`,
    'Primero, para cada toma (un corte de cámara empieza una toma nueva), revisa objetos y personas desde el PRIMER fotograma hasta el ÚLTIMO aplicando física irreversible y persistencia de daño: si el prompt pide que algo se rompa, caiga, arda o dispare, ese cambio ES deseado pero DEBE seguir roto, caído o quemado hasta el último fotograma (si se regenera intacto es ❌). En cambio, cualquier objeto que aparezca o desaparezca sin causa física ni orden del prompt (p. ej. un botafuegos o herramienta que desaparece de la mano), cambie de forma o se duplique es ❌.',
    'Después escribe una línea que empiece por «Personas:» con, para cada toma, cuántas personas se ven en el primer fotograma, cuántas en el último y cuántas pide el prompt. Cuéntalas de una en una en la hoja de contacto / fotogramas adjuntos. Es ❌ si en algún momento hay menos o más personas de las que pide el prompt, si alguien desaparece/sale del cuadro/aparece de la nada, si hay personas congeladas o rígidas como maniquíes cuando el prompt pide acción viva, o si hay gemelos/clones con la misma cara, barba o ropa repetida entre personajes distintos (salvo uniforme idéntico pedido expresamente).',
    ...((turn) => (turn ? [turnReviewNote(turn)] : []))(cameraTurnOf(clip)),
    ...(opts.localNotes && opts.localNotes.length ? [`Avisos automáticos del pre-filtro local: ${opts.localNotes.join(' ')}`] : []),
    // (as it was asked for: without fixed-mount wording, nothing extraneous looks requested)
    `Prompt del video: «${cameraWithoutTripod(cleanFlowPrompt(clip.videoPrompt || clip.imagePrompt)).replace(/@/g, '')}»`,
    `1) Describe segundo a segundo (0-1 s, 1-2 s … ${Math.max(1, secs - 1)}-${secs} s) lo que se ve usando el video y la hoja 4×4.`,
    '2) Escribe una sola línea que empiece por «Objetos:» con cada objeto y persona importante y si en algún momento aparece, desaparece, se regenera tras romperse, cambia de forma, se deforma o se duplica. Fíjate sobre todo en los objetos que los personajes manipulan y en las manos.',
    '3) Comprueba que la acción, el movimiento vivo de los personajes (no congelados), el encuadre, la coherencia de luz y hora del día en ambos sentidos (p. ej. sin luz de día entrando por una ventana en escena nocturna de velas; y, solo como aviso por ahora, señala si aparece vela, farol, lámpara de aceite o antorcha encendida como luz de ambiente para alumbrar con llama, brasa o halo cálido en escena diurna/soleada/de ventana luminosa — vela/lámpara apagada o «unlit», fuego que pertenece a la acción como forja, hoguera, cañonazo, incendio o barco ardiendo, noche explícita o interior sin ventanas como calabozo, bodega o sótano = OK), el realismo físico e histórico (sin bolas de fuego ni explosiones modernas irreales en madera de época, y sin cielo u horizonte moviéndose pegado al barco o personaje) y la época coinciden con el prompt.',
    'Termina con estas cuatro líneas exactas, en este orden y al final de todo:',
    'ARREGLO: si el veredicto es ❌ o ⚠️, una instrucción breve y concreta de qué corregir al regenerar (qué objeto mantener, qué daño no regenerar, qué personas animar o diferenciar, qué luz corregir); si es ✅, escribe «ninguno».',
    'RESUMEN: una frase con lo más importante.',
    'VEREDICTO: ✅ si está bien, ⚠️ si hay un detalle menor que el usuario debe decidir, ❌ si hay que regenerarlo.',
    'CAUSA: imagen si el fallo ya está en la imagen inicial, video si aparece al animar, ninguna si no hay fallo.',
  ].join('\n');
  return hasStrip ? appendContinuityAddendumToPrompt(basePrompt, opts.continuityRefs || []) : basePrompt;
}

const run = (bin: string, args: string[], timeoutMs = 30000) =>
  new Promise<{ code: number; stderr: string }>((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err: any, _out, stderr) =>
      resolve({ code: err ? Number(err.code) || 1 : 0, stderr: String(stderr || '') })
    );
  });

/**
 * Single lightweight 4×4 contact sheet (16 timestamped frames covering start, middle and end) for clip reviews.
 * Returned as a 1-element array so every caller attaches just 1 compact JPEG (~200–350 KB) alongside the video.
 */
export async function reviewFrames(
  ffmpeg: string,
  video: string,
  outDir: string,
  runFile: (bin: string, args: string[], timeoutMs?: number) => Promise<{ code: number; stderr: string }> = runBackgroundProcess,
  opts: { durationSec?: number } = {}
): Promise<Array<{ t: number; file: string; times?: number[]; durationSec?: number; contactSheet?: boolean }>> {
  const sheet = await buildContactSheet(ffmpeg, video, outDir, runFile, { durationSec: opts.durationSec });
  if (!sheet) return [];
  return [{ t: sheet.times[0] ?? 0, file: sheet.file, times: sheet.times, durationSec: sheet.durationSec, contactSheet: true }];
}

export function registerGeminiProductionRoutes(app: any, deps: GeminiProdDeps) {
  const dir = path.join(deps.dataDir, 'gemini-production');
  /** the second look at the camera turns (closeLook.ts) is only made while this file is there: no restart is needed */
  const closeLookIsOn = () => fs.existsSync(path.join(dir, CLOSE_LOOK_ON));
  /** Hoja 3 hot switch (off by default; on with `ref-cache-activo`, immediately killed by `ref-cache-apagado`). */
  const refCacheRoot = defaultRefCacheStoreRoot();
  const refCacheOn = () => isRefCacheWiringEnabled(refCacheRoot);
  fs.mkdirSync(dir, { recursive: true });
  const fileFor = (docId: string) => path.join(dir, `${docId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
  const jobs = new Map<string, ProdJob>();

  const freshJob = (docId: string, engine: GeminiProdEngine = 'FLOW'): ProdJob => ({
    docId,
    engine,
    running: false,
    phase: 'idle',
    step: '',
    updatedAt: Date.now(),
    refs: {},
    clips: {},
    log: [],
  });
  const loadJob = (docId: string): ProdJob => {
    const cached = jobs.get(docId);
    if (cached) return cached;
    let job = freshJob(docId);
    try {
      const raw = JSON.parse(fs.readFileSync(fileFor(docId), 'utf8'));
      if (raw && raw.docId === docId) job = { ...job, ...raw };
    } catch {}
    // A job left "running" by a server that stopped is not running any more: it is resumed by hand
    if (job.running) {
      job.running = false;
      job.phase = 'stopped';
      job.step = 'El servidor se reinició a mitad del trabajo. Pulsa «Retomar» para seguir donde se quedó.';
      job.current = undefined;
    }
    jobs.set(docId, job);
    return job;
  };
  const saveJob = (job: ProdJob) => {
    job.updatedAt = Date.now();
    try {
      const f = fileFor(job.docId);
      const tmp = `${f}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(job, null, 1));
      fs.renameSync(tmp, f);
    } catch (e) {
      console.warn('[GeminiProd] No se pudo guardar el estado:', e);
    }
  };
  const say = (job: ProdJob, step: string) => {
    job.step = step;
    const stamp = new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', timeZone: 'America/New_York' });
    // 150 lines: the checks of the pictures add about three per clip (12/18/2026)
    job.log = [...job.log, `${stamp} ${step}`].slice(-150);
    // the server log carries the hour too (12/23/2026): a run of failures could not be placed in time without it
    const clock = new Date().toLocaleTimeString('en-GB', { hour12: false, timeZone: 'America/New_York' });
    console.log(`[GeminiProd] ${clock} ${job.docId}: ${step}`);
    saveJob(job);
  };

  const findDoc = (docId: string) => deps.readDocumentaries().find((d: any) => d && d.id === docId) || null;
  // Read only: never change what this returns (a frozen object when the server gives its own copy)
  const peekDoc = (docId: string) => (deps.peekDocumentary ? deps.peekDocumentary(docId) : findDoc(docId));
  const anyRunning = () => [...jobs.values()].some((j) => j.running);
  // The checks of the initial images switched off without a restart (12/18/2026): a file named
  // «revision-imagen-apagada» in this folder (data/gemini-production); read before every check
  const imageChecksOff = () => fs.existsSync(path.join(dir, 'revision-imagen-apagada'));
  const clipNarrationText = (clip: any): string =>
    String(clip?.narrationSegment || clip?.narration || clip?.scriptText || '').trim();
  // Size + mtime signature only: never reads full video/image files (avoids triggering iCloud downloads).
  const fileStatSig = (file: string): string => {
    try {
      const st = fs.statSync(file);
      return st.isFile() && st.size > 0 ? `${st.size}:${Math.floor(st.mtimeMs / 1000)}` : '';
    } catch {
      return '';
    }
  };
  let preAnimateDrainHook: (() => void) | null = null;
  const activeFlowTempImages = new Map<string, Map<number, string>>();
  const clipPreAnimateFingerprint = (
    clipsDir: string,
    files: string[],
    clip: any
  ): {
    fp: string;
    imageHash: string;
    imgFile: string;
    imgPath: string;
    prevPath: string;
    videoPrompt: string;
    imagePrompt: string;
    narration: string;
  } => {
    const n = Number(clip?.clipNumber);
    const imgFile = initialImageOf(files, n);
    const imgPath = imgFile ? path.join(clipsDir, imgFile) : '';
    const prevFile = n > 1 ? clipVideoOf(files, n - 1) : '';
    const prevPath = prevFile ? path.join(clipsDir, prevFile) : '';
    const imageHash = imgPath ? fileStatSig(imgPath) : '';
    const prevClipHash = prevPath ? fileStatSig(prevPath) : '';
    const videoPrompt = clip?.isStaticBroll ? '' : String(clip?.videoPrompt || '');
    const imagePrompt = String(clip?.imagePrompt || '');
    const narration = clipNarrationText(clip);
    const fp = computePreAnimateFingerprint({ imageHash, videoPrompt, imagePrompt, narration, prevClipHash });
    return { fp, imageHash, imgFile, imgPath, prevPath, videoPrompt, imagePrompt, narration };
  };

  // ---------------------------------------------------------------- orders to Gemini (through the extension)
  type OrderOutcome = {
    ok: boolean;
    dataUrl?: string;
    text?: string;
    error?: string;
    limit?: boolean;
    contentRefused?: boolean;
    vidsDocUrl?: string;
    /** the extension restarted while the order was in its hands: it is asked again at once */
    restarted?: boolean;
  };
  type OrderKind = 'IMAGE' | 'VIDEO' | 'REVIEW' | 'VIDS';
  const activeVidsLaneOwners = new Set<string>();
  const vidsConcurrencyNow = () => Math.max(1, Math.min(3, Math.floor(Number(deps.vidsConcurrencyLimit?.() || 1))));
  const clipIdentityKey = (clip: any): string => {
    const id = String(clip?.id || '').trim();
    if (id) return `id:${id}`;
    const norm = (s: any) =>
      String(s || '')
        .replace(/^\s*(?:Image|Clip)\s+\d+(?:_END)?\s*[:\-]\s*/i, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
    const raw = `${norm(clip?.imagePrompt)}|${norm(clip?.videoPrompt)}|${norm(clip?.narrationSegment || clip?.narration || clip?.scriptText)}`;
    return `fp:${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}`;
  };
  const syncClipHistory = (job: ProdJob, clip: any, st: ClipJobState) => {
    if (!clip) return;
    const key = st.clipKey || clipIdentityKey(clip);
    st.clipKey = key;
    if (!job.clipHistory) job.clipHistory = {};
    job.clipHistory[key] = {
      ...(st.peopleFailedAttempts ? { peopleFailedAttempts: st.peopleFailedAttempts } : {}),
      ...(st.flowPaidFailed ? { flowPaidFailed: true } : {}),
      ...(st.lastVideoEngine ? { lastVideoEngine: st.lastVideoEngine } : {}),
      ...(st.paidAttemptReservation ? { paidAttemptReservation: st.paidAttemptReservation } : {}),
      updatedAt: Date.now(),
    };
  };
  const hydrateClipIdentity = (job: ProdJob, clip: any, st: ClipJobState) => {
    if (!clip) return st;
    const key = clipIdentityKey(clip);
    if (!job.clipHistory) job.clipHistory = {};
    if (st.clipKey && st.clipKey !== key) {
      // Clip was renumbered: do NOT let the new clip inherit the old clip's paid/failure history!
      const savedForKey = job.clipHistory[key];
      st.clipKey = key;
      st.peopleFailedAttempts = savedForKey?.peopleFailedAttempts;
      st.flowPaidFailed = savedForKey?.flowPaidFailed;
      st.lastVideoEngine = savedForKey?.lastVideoEngine;
      st.paidAttemptReservation = savedForKey?.paidAttemptReservation;
      return st;
    }
    st.clipKey = key;
    const hist = job.clipHistory[key];
    if (hist) {
      st.peopleFailedAttempts = Math.max(Number(st.peopleFailedAttempts) || 0, Number(hist.peopleFailedAttempts) || 0) || undefined;
      if (hist.flowPaidFailed) st.flowPaidFailed = true;
      if (!st.lastVideoEngine && hist.lastVideoEngine) st.lastVideoEngine = hist.lastVideoEngine;
      if (!st.paidAttemptReservation && hist.paidAttemptReservation) st.paidAttemptReservation = hist.paidAttemptReservation;
    }
    syncClipHistory(job, clip, st);
    return st;
  };
  const pendingOrders = new Map<
    string,
    {
      resolve: (o: OrderOutcome) => void;
      timer: NodeJS.Timeout;
      kind: string;
      ownerTag?: string;
      fileReview?: boolean;
      auditPrompt?: boolean;
      auditReqId?: string;
      preAnimateDocId?: string;
    }
  >();

  // Hoja 1 (Entrega A): global 5-second spacing between Gemini web dispatches (IMAGE/VIDEO/REVIEW), active ONLY when
  // reparto-vias-activo is enabled or draining a parallel session (Skeptic #1: zero behavior change when switch is OFF).
  const threeLaneSwitchPath = deps.threeLaneSwitchPath ?? DEFAULT_THREE_LANE_SWITCH_PATH;
  const geminiOrderGapMs = Math.max(0, Number(deps.geminiOrderGapMs ?? 0));
  let parallelSessionActive = false;
  const isThreeLaneActiveForRuntime = (): boolean =>
    parallelSessionActive || readThreeLaneSwitch(threeLaneSwitchPath).enabled;

  let lastGeminiDispatchAt = 0;
  let geminiDispatchChain: Promise<void> = Promise.resolve();
  const reserveGeminiDispatchSlot = (shouldStop?: () => boolean): Promise<boolean> => {
    if (geminiOrderGapMs <= 0 || !isThreeLaneActiveForRuntime()) return Promise.resolve(!shouldStop?.());
    const runSlot = geminiDispatchChain.then(async () => {
      if (shouldStop?.()) return false;
      const waitMs = Math.max(0, lastGeminiDispatchAt + geminiOrderGapMs - Date.now());
      if (waitMs > 0) {
        const until = Date.now() + waitMs;
        while (Date.now() < until) {
          if (shouldStop?.()) return false;
          await new Promise((r) => setTimeout(r, Math.min(250, until - Date.now())));
        }
      }
      return !shouldStop?.();
    });
    geminiDispatchChain = runSlot.then(
      () => undefined,
      () => undefined
    );
    return runSlot;
  };

  // Hoja 1 (Entrega A): cancellable FIFO Gemini web media lane (IMAGE/VIDEO) active ONLY when reparto-vias-activo is ON or draining.
  // Skeptic #2: cancellation via «Parar» wakes queued waiters immediately while preserving FIFO order, and the 10-min cap starts on entry.
  interface GeminiMediaWaiter {
    owner: string;
    shouldStop?: () => boolean;
    isAlive?: () => boolean;
    useExternalLane?: boolean;
    deadline: number;
    resolve: (release: (() => void) | null) => void;
  }
  let geminiMediaBusy = false;
  let geminiMediaOwner = '';
  const geminiMediaQueue: GeminiMediaWaiter[] = [];
  let geminiMediaPumpTimer: NodeJS.Timeout | null = null;
  const GEMINI_MEDIA_WAIT_MAX_MS = 10 * 60 * 1000;

  const stopGeminiMediaPumpTimer = () => {
    if (geminiMediaPumpTimer) {
      clearInterval(geminiMediaPumpTimer);
      geminiMediaPumpTimer = null;
    }
  };

  const pumpGeminiMediaQueue = () => {
    const now = Date.now();
    // 1) Immediately cancel/expire any waiter without waiting for the active holder, preserving FIFO order of the rest.
    for (let i = geminiMediaQueue.length - 1; i >= 0; i--) {
      const w = geminiMediaQueue[i];
      if (w.shouldStop?.() || now >= w.deadline) {
        geminiMediaQueue.splice(i, 1);
        w.resolve(null);
      }
    }
    // 2) Grant turn to head of queue if lane is free.
    while (!geminiMediaBusy && geminiMediaQueue.length > 0) {
      const head = geminiMediaQueue[0];
      if (head.shouldStop?.() || Date.now() >= head.deadline) {
        geminiMediaQueue.shift();
        head.resolve(null);
        continue;
      }
      let extRelease: (() => void) | undefined;
      if (deps.acquireGeminiLane && (head.useExternalLane || isThreeLaneActiveForRuntime() || povActiveByEngine.size >= 2)) {
        let claim: { ok: boolean; busyReason?: string; release?: () => void };
        try {
          claim = deps.acquireGeminiLane(head.owner, { isAlive: head.isAlive });
        } catch {
          // Skeptic R2: never leave a throwing waiter wedging the FIFO queue; drop it as cancelled and advance.
          geminiMediaQueue.shift();
          head.resolve(null);
          continue;
        }
        if (!claim.ok) break;
        extRelease = claim.release;
      }
      geminiMediaQueue.shift();
      geminiMediaBusy = true;
      geminiMediaOwner = head.owner;
      let released = false;
      head.resolve(() => {
        if (released) return;
        released = true;
        geminiMediaBusy = false;
        if (geminiMediaOwner === head.owner) geminiMediaOwner = '';
        try {
          extRelease?.();
        } catch {}
        pumpGeminiMediaQueue();
      });
    }
    if (geminiMediaQueue.length === 0) {
      stopGeminiMediaPumpTimer();
    } else if (!geminiMediaPumpTimer) {
      geminiMediaPumpTimer = setInterval(pumpGeminiMediaQueue, 150);
      geminiMediaPumpTimer.unref?.();
    }
  };

  const takeGeminiMediaTurn = (
    owner: string,
    shouldStop?: () => boolean,
    isAlive?: () => boolean,
    opts: { forceLocalSerialize?: boolean } = {}
  ): Promise<(() => void) | null> => {
    // Skeptic #1 (Entrega A): when switch is OFF and not draining, single documentary has zero new serialization.
    // Skeptic #3 (pov-3lanes): concurrent shorts ALWAYS serialize Gemini media even when reparto-vias-activo is OFF.
    const mustSerialize = Boolean(opts.forceLocalSerialize) || isThreeLaneActiveForRuntime() || povActiveByEngine.size >= 2;
    if (!mustSerialize) return Promise.resolve(() => {});
    if (shouldStop?.()) return Promise.resolve(null);
    return new Promise<(() => void) | null>((resolve) => {
      geminiMediaQueue.push({
        owner,
        shouldStop,
        isAlive,
        useExternalLane: isThreeLaneActiveForRuntime() || povActiveByEngine.size >= 2,
        deadline: Date.now() + GEMINI_MEDIA_WAIT_MAX_MS,
        resolve,
      });
      pumpGeminiMediaQueue();
    });
  };

  const canRunParallelDocAndShort = (docId: string, docTitle?: string): boolean => {
    const sw = readThreeLaneSwitch(threeLaneSwitchPath, docId, docTitle);
    return sw.enabled && sw.allowedForDoc;
  };

  const sendOrder = (
    kind: OrderKind,
    docId: string,
    prompt: string,
    attachPaths: string[],
    timeoutMs: number,
    extra: Record<string, any> = {},
    shouldStop?: () => boolean
  ): Promise<OrderOutcome> => {
    const applyGap = kind !== 'VIDS' && geminiOrderGapMs > 0 && isThreeLaneActiveForRuntime();
    const dispatchNow = () => {
      const now = Date.now();
      const commandId = `gprod-${kind.toLowerCase()}-${now}-${Math.random().toString(36).slice(2, 7)}`;
      return new Promise<OrderOutcome>((resolve) => {
        if (shouldStop?.()) {
          resolve({ ok: false, error: 'Parado.' });
          return;
        }
        if (applyGap) lastGeminiDispatchAt = now;
        const timer = setTimeout(() => {
          pendingOrders.delete(commandId);
          deps.dropGeminiOrder(commandId);
          resolve({ ok: false, error: `${kind === 'VIDS' ? 'Vids' : 'Gemini'} no terminó en ${Math.round(timeoutMs / 60000)} minutos.` });
        }, timeoutMs);
        pendingOrders.set(commandId, {
          resolve,
          timer,
          kind,
          ...(extra.ownerTag ? { ownerTag: String(extra.ownerTag) } : {}),
          ...(extra.fileReview ? { fileReview: true } : {}),
          ...(extra.auditPrompt ? { auditPrompt: true } : {}),
          ...(extra.auditReqId ? { auditReqId: String(extra.auditReqId) } : {}),
          ...(extra.preAnimateDocId ? { preAnimateDocId: String(extra.preAnimateDocId) } : {}),
        });
        deps.enqueueGeminiOrder({
          commandId,
          remoteCommandId: commandId,
          docId,
          action: 'SEND_PROMPT',
          // One line, as the page sends it: a line break in Gemini's box would send the order half written
          prompt: prompt
            .replace(/\r\n/g, '\n')
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .join('   '),
          prodOrder: true,
          prodKind: kind,
          attachPaths,
          stageNumber: kind === 'REVIEW' ? GEMINI_PROD_REVIEW_STAGE : GEMINI_PROD_MEDIA_STAGE,
          taskType: kind === 'REVIEW' ? 'GEMINI_PROD_REVIEW' : `GEMINI_PROD_${kind}`,
          enableCreateImage: kind === 'IMAGE',
          enableCreateVideo: kind === 'VIDEO',
          aspectRatio: '16:9',
          videoDuration: '10',
          mediaType: kind === 'IMAGE' ? 'GEMINI_PROD_IMAGE' : kind === 'VIDEO' ? 'GEMINI_PROD_VIDEO' : '',
          enableHighModel: kind !== 'REVIEW',
          enableArgonLow: false,
          enableCarbonLow: false,
          preferredModel: 'HELIUM',
          thinkingLevel: kind === 'REVIEW' ? 'MEDIUM' : 'HIGH',
          enableDeepResearch: false,
          standaloneNewChat: true,
          noNotebook: true,
          skipModelSwitch: false,
          autoSubmit: true,
          focusTab: false,
          videoName: '',
          deepResearchVideoName: '',
          geminiChatUrl: '',
          geminiDeepResearchChatUrl: '',
          notebookName: '',
          createdAt: now,
          // the review's text answer comes back through remote-stage-result; images and videos through order-result
          remoteStage: kind === 'REVIEW',
          // dedicated work tab per review so 2–3 concurrent reviews run in parallel without racing on a shared tab
          parallelNewTab: kind === 'REVIEW',
          noReclaim: true,
          // a Google Vids clip: the extension sends it to its Vids driver, never to a Gemini tab
          ...(kind === 'VIDS' ? { vidsOrder: true, enableCreateVideo: false } : {}),
          ...extra,
        });
      });
    };
    if (applyGap) {
      return reserveGeminiDispatchSlot(shouldStop).then((ok) => (ok ? dispatchNow() : { ok: false, error: 'Parado.' }));
    }
    return dispatchNow();
  };

  // Controlled concurrency for Gemini web reviews (5 parallel tabs, the user 12/28/2026; 0 API; drops to 1 + shared cooldown on
  // any rate limit so parallel tabs never stampede Gemini after a 1155).
  const reviewConcurrency = Math.max(1, Math.min(5, Number(process.env.HUELLAS_REVIEW_CONCURRENCY) || 5));
  const reviewSemaphore = createReviewSemaphore(reviewConcurrency, { capNow: deps.geminiTabsNow });
  const takeReviewTurn = async (shouldStop?: () => boolean): Promise<(() => void) | null> => reviewSemaphore.acquire(shouldStop);

  const settle = (commandId: string, outcome: OrderOutcome): boolean => {
    const waiting = pendingOrders.get(commandId);
    if (!waiting) return false;
    pendingOrders.delete(commandId);
    clearTimeout(waiting.timer);
    waiting.resolve(outcome);
    try {
      deps.dropGeminiOrder(commandId);
    } catch {}
    if (preAnimateDrainHook) queueMicrotask(() => preAnimateDrainHook?.());
    return true;
  };

  // ---------------------------------------------------------------- a finished MP4, reviewed on request (12/23/2026)
  // Up to five at a time (12/28/2026), each verdict tied to its clip and its file, and never beside a production: a production (or a Tráiler 3) that starts goes first, and the file's
  // review is let go. It gives a verdict and nothing else: no job, no clip and no file of the documentary is touched.
  interface FileReview {
    id: string;
    docId: string;
    clipNumber: number;
    fileName: string;
    step: 'copia' | 'gemini' | 'terminada';
    startedAt: number;
    /** why it was let go ('' = it goes on) */
    cancelled: string;
  }
  const fileReviewDir = path.join(dir, 'revision-archivo');
  // the copy of a review that the server's restart cut short
  try {
    fs.rmSync(fileReviewDir, { recursive: true, force: true });
  } catch {}
  const FILE_REVIEWS_AT_ONCE = 5;
  const fileReviews = new Set<FileReview>();
  /** the last verdicts, the newest first */
  const lastFileReviews: Array<Record<string, any>> = [];
  const letFileReviewGo = (why: string) => {
    if (!fileReviews.size) return;
    for (const fr of fileReviews) fr.cancelled = fr.cancelled || why;
    for (const [id, w] of Array.from(pendingOrders.entries())) if (w.fileReview) settle(id, { ok: false, error: why });
  };

  // ---------------------------------------------------------------- saving files (same routes as Flow's clips)
  const saveAsset = async (root: string, subFolder: string, fileName: string, dataUrl: string) => {
    const r = await fetch(`http://127.0.0.1:${deps.port}/api/flow/save-asset-to-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderPath: root, subFolder, fileName, dataUrl }),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || !j?.ok) throw new Error(j?.error || `No se pudo guardar ${fileName} (${r.status}).`);
    return j as { savedPath: string; fileName: string };
  };

  // ---------------------------------------------------------------- prompts
  // The sheets of the characters of a picture (`who`: who that person is in its text), and what its prompt names with an @Tag
  interface Attached { tag: string; file: string; who?: string }
  const refAttachments = (
    prompt: string,
    refsDir: string,
    sheets: PictureSheet[] = [],
    without: PictureSheet[] = [],
    cacheOpts?: { docId: string; docFolder?: string; preferCache?: boolean }
  ) => {
    const files = listDir(refsDir);
    const useCache = Boolean(cacheOpts?.docId && refCacheOn());
    const attached: Attached[] = [];
    for (const { tag, who } of [...sheets, ...tagsInPrompt(prompt).map((t): { tag: string; who?: string } => ({ tag: t }))]) {
      if ([...attached, ...without].some((a) => a.tag.toLowerCase() === tag.toLowerCase())) continue;
      if (useCache && cacheOpts) {
        const hit = resolveRefFile({
          storeRoot: refCacheRoot,
          docId: cacheOpts.docId,
          tag,
          docFolder: cacheOpts.docFolder,
          preferCache: cacheOpts.preferCache,
        });
        if (hit.ok && hit.filePath) {
          attached.push({ tag, file: hit.filePath, ...(who ? { who } : {}) });
          continue;
        }
      }
      const f = referenceFileOf(files, tag);
      if (f) attached.push({ tag, file: path.join(refsDir, f), ...(who ? { who } : {}) });
    }
    return attached;
  };
  // A clip with two shots names its @Tag only for the first one (Video 35, clips 3 and 4): the references whose
  // name is described in the video prompt (the place or person of the second shot) are added for the video
  const STOP_WORDS = new Set(['the', 'and', 'with', 'from', 'into', 'over', 'under', 'inside', 'outside', 'near']);
  const refsNamedInText = (text: string, refsDir: string, already: Array<{ tag: string }>) => {
    const words = new Set(
      String(text || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .split(/[^a-z0-9]+/)
        .filter(Boolean)
    );
    const out: Array<{ tag: string; file: string }> = [];
    for (const f of listDir(refsDir)) {
      if (!/\.(png|jpe?g|webp)$/i.test(f)) continue;
      const tag = `@${f.replace(/\.[^.]+$/, '').replace(/^@+|^ref_/i, '')}`;
      if (already.some((a) => a.tag.toLowerCase() === tag.toLowerCase())) continue;
      const key = tag
        .slice(1)
        .toLowerCase()
        .split(/[_\s-]+/)
        .filter((w) => w.length >= 4 && !/^\d+$/.test(w) && !STOP_WORDS.has(w));
      if (key.length < 2) continue;
      const hits = key.filter((w) => words.has(w) || words.has(w.replace(/s$/, ''))).length;
      if (hits < 2 || hits / key.length < 0.6) continue;
      // the reference of a place drags the scene there (Video 35, clip 4): never when the shot is away from it
      const away = new RegExp(
        `\\b(outside|beyond|away from|leaving|left|off the coast of|off|far from|fuera de|lejos de|saliendo de)\\s+(?:the\\s+|de\\s+|del\\s+)?(?:[a-z]+\\s+){0,3}(?:${key.join('|')})\\b`,
        'i'
      );
      if (away.test(String(text || ''))) continue;
      out.push({ tag, file: path.join(refsDir, f) });
    }
    return out;
  };
  const replaceTags = (text: string, attached: Array<{ tag: string }>, firstImageNumber: number) =>
    text.replace(TAG_RE, (_m, name) => {
      const idx = attached.findIndex((a) => a.tag.toLowerCase() === `@${name}`.toLowerCase());
      const label = humanName(`@${name}`);
      return idx >= 0 ? `${label} (reference image ${idx + firstImageNumber})` : label;
    });

  const imagePromptFor = (clip: any, attached: Attached[]) => {
    const body = replaceTags(cleanFlowPrompt(clip.imagePrompt), attached, 1);
    const refsLine = attached.length
      ? `Attached reference images: ${attached.map((a, i) => `image ${i + 1} = ${a.who || humanName(a.tag)}`).join('; ')}. ${
          attached.some((a) => a.who)
            ? `Each of those people is the very same person as in the attached image: the same face, skin tone, hair or wig, beard, age and build, recognised at first sight. Clothes, hat, objects, pose and place are the ones of the text below, and only when it says nothing the ones of the image. A reference with several views is ONE person on a studio background: draw that person once, inside one single full-frame scene, never a grid and never that background. ${
                attached.some((a) => !a.who) ? 'Keep every place and object exactly as in its reference image. ' : ''
              }`
            : "Keep every person's face, age, hair and costume, and every place's architecture, exactly as in its reference image. "
        }`
      : '';
    return `${refsLine}${body}${exactCountLine(body)} No tables, chairs or furniture the prompt does not mention. Landscape 16:9 image, photorealistic, no text.`;
  };
  // Google Vids «Animate» (one picture, no references): the picture is the opening frame (Video 35, 12/15/2026)
  const vidsPromptFor = (clip: any, seconds: number) => {
    const body = cameraWithoutTripod(cleanFlowPrompt(clip.videoPrompt || clip.imagePrompt)).replace(/@/g, '');
    // Omni sometimes cuts and starts the shot again halfway (Video 35, clips 22 and 23): one take unless the prompt
    // asks for two shots on purpose
    const oneTake = /\b(two shots|second shot|hard cut|cuts? to|shot 2)\b/i.test(body) ? '' : ' Single continuous take: no cuts, no jump back, no zoom out, no restart, no loop.';
    return `Animate the attached image: it is the exact opening frame of this ${seconds}-second video, with the same composition, people, costumes, objects and lighting. ${body}${exactCountLine(body)}${oneTake} ${VIDEO_STABILITY_RULES}`;
  };
  const videoPromptFor = (clip: any, attached: Attached[]) => {
    const body = cameraWithoutTripod(cleanFlowPrompt(clip.videoPrompt || clip.imagePrompt)).replace(/@/g, '');
    const refsLine = attached.length
      ? ` Images ${attached.map((_a, i) => i + 2).join(', ')} are references of ${attached.map((a) => a.who || humanName(a.tag)).join(', ')}: ${
          attached.some((a) => a.who)
            ? `those people are the very same ones wherever they appear (also in a second shot), with the same face, skin tone, hair or wig, beard, age and build; their clothes and objects are the ones of image 1 and of this text. A reference with several views is ONE person, never a grid.${
                attached.some((a) => !a.who) ? ' The places and objects stay exactly as in their image.' : ''
              }`
            : 'keep their faces, costumes and architecture identical wherever they appear (also in a second shot).'
        }`
      : '';
    return `Attached image 1 is the exact opening frame of this video: start from it with the same composition, people, costumes, objects and lighting.${refsLine} ${body}${exactCountLine(body)} ${VIDEO_STABILITY_RULES}`;
  };
  const referencePromptFor = (ref: any, prompt: string) =>
    String(ref?.category || '') === 'objeto'
      ? `${prompt.replace(/@/g, '')} Reference image of this one object alone on a plain smooth neutral grey studio background, the whole object in frame: no people, no hands, no furniture, even soft light, landscape 16:9, photorealistic, no text.`
      : String(ref?.category || '') === 'entorno_hero'
      ? `${prompt.replace(/@/g, '')} Reference image of this place or vessel: one single wide establishing frame (not a grid, not several views), no people, even daylight, landscape 16:9, photorealistic, no text.`
      : String(ref?.category || '') === 'persona'
      ? `${prompt.replace(/@/g, '')} Portrait reference of this one person alone, ${
          // a sheet that asks for six views is not a single figure (one from before may only describe the person)
          /6-view|3x2/i.test(prompt) ? 'the six views in one single picture, always the same face' : 'standing, full figure'
        }, on a plain smooth neutral grey studio background: no furniture, no chairs, no windows, no vehicles, no props and no other people. Even light, landscape 16:9, photorealistic, no text.`
      : `${prompt.replace(/@/g, '')} Reference image of this place: a clear wide establishing view, no people, even daylight, landscape 16:9, photorealistic, no text.`;

  // ---------------------------------------------------------------- one job
  const isLimit = (o: OrderOutcome) => Boolean(o.limit || LIMIT_RE.test(String(o.error || '')));

  async function runJob(job: ProdJob, opts: { scope: 'all' | 'refs' | 'clips'; fromClip?: number; onlyClips?: number[]; review: boolean }) {
    const doc = findDoc(job.docId);
    if (!doc) throw new Error('No se encontró el documental.');
    // a turn that has its ending picture (or its action) by now, or is no longer one, does not go on saying that it lacks it
    for (const c of Array.isArray(doc.clips) ? doc.clips : []) {
      const st = job.clips[String(Number(c?.clipNumber))];
      if ((st?.note !== NO_ENDING && st?.note !== IDLE_TURN) || turnWaits(doc, c)) continue;
      // written again: what an earlier version of the app left in Flow under its names was made with the other text
      if (st.note === IDLE_TURN) Object.assign(st, { redoAsked: true, redoPictures: true });
      st.note = '';
      if (st.video === 'error') st.video = 'pending';
    }
    const root = deps.resolveDocFolder(doc);
    if (!root || !fs.existsSync(root)) throw new Error('No se encontró la carpeta del documental en esta Mac.');
    const refsDir = path.join(root, '04_Referencias');
    const clipsDir = path.join(root, '05_Clips_Video');
    const rejectDir = path.join(dir, 'rechazados', job.docId.replace(/[^a-zA-Z0-9_-]/g, '_'));
    fs.mkdirSync(refsDir, { recursive: true });
    fs.mkdirSync(clipsDir, { recursive: true });
    // «Parar» or Gemini's usage limit: both workers stop
    let halted = false;
    // «Vids» engine: true once Vids says it reached its usage limit (the rest of the videos are made in Gemini)
    let vidsOff = false;
    // Vids failing twice in a row for any other reason (its page changed, a setting not taken): the rest in Gemini
    let vidsFailsInARow = 0;
    // Vids takes JPG or PNG only: a WebP picture goes as a JPG copy
    const vidsReadyImage = async (imagePath: string) => {
      if (!/\.webp$/i.test(imagePath)) return imagePath;
      const out = path.join(dir, 'vids-tmp', `${path.basename(imagePath, path.extname(imagePath))}.jpg`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const r = await run(deps.ffmpegPath(), ['-hide_banner', '-nostdin', '-y', '-i', imagePath, '-q:v', '2', out]);
      return r.code === 0 && fs.existsSync(out) ? out : imagePath;
    };
    const stopNow = () => Boolean(job.stopRequested) || halted;
    // A wait that a stop cuts short
    const pause = async (ms: number) => {
      const until = Date.now() + ms;
      while (Date.now() < until && !stopNow()) await new Promise((r) => setTimeout(r, 1000));
    };

    const giveUpOnLimit = (o: OrderOutcome) => {
      if (!isLimit(o)) return false;
      if (!halted) {
        halted = true;
        job.phase = 'limit';
        job.lastError = o.error || '';
        say(job, `⏸️ Gemini llegó a su límite de uso (${String(o.error || '').slice(0, 140)}). Pulsa «Retomar» más tarde.`);
      }
      return true;
    };
    // An order that waits out «one video at a time» (an earlier video still running after a stop or a time-out)
    // instead of counting it as a failure: up to 5 waits of 3 minutes
    const orderWithPatience = async (
      kind: OrderKind,
      prompt: string,
      attachPaths: string[],
      timeoutMs: number,
      extra: Record<string, any> = {}
    ): Promise<OrderOutcome> => {
      let out: OrderOutcome = { ok: false, error: 'Parado.' };
      let busyWaits = 0;
      let limitWaits = 0;
      let restartWaits = 0;
      for (;;) {
        if (stopNow()) return { ok: false, error: 'Parado.' };
        const release =
          kind === 'REVIEW'
            ? await takeReviewTurn(stopNow)
            : kind === 'IMAGE' || kind === 'VIDEO'
            ? await takeGeminiMediaTurn(`doc:${job.docId}:${kind}`, stopNow, () => activeDocId === job.docId)
            : null;
        if ((kind === 'REVIEW' || kind === 'IMAGE' || kind === 'VIDEO') && !release) return { ok: false, error: 'Parado.' };
        try {
          if (stopNow()) return { ok: false, error: 'Parado.' };
          out = await sendOrder(kind, job.docId, prompt, attachPaths, timeoutMs, { ownerTag: `doc:${job.docId}`, ...extra }, stopNow);
        } finally {
          if (release) release();
        }
        if (kind === 'REVIEW') {
          if (out.ok) reviewSemaphore.noteSuccess();
          else if (isLimit(out)) reviewSemaphore.noteRateLimit();
        }
        if (out.ok || stopNow()) return out;
        // The extension restarted with the order in its hands (a reload for new code: clip 32 at 4:49 PM and clip 41
        // at 10:06 PM of Video 35, 12/16/2026, each waited for the time-out until stopped by hand): asked again at
        // once, the clip's tries untouched
        if (out.restarted && restartWaits < 5) {
          restartWaits += 1;
          say(job, `🔁 La extensión de Chrome se reinició a mitad del pedido; se vuelve a pedir ahora (${restartWaits}/5).`);
          await pause(15 * 1000);
          continue;
        }
        if (ONE_AT_A_TIME_RE.test(String(out.error || '')) && busyWaits < 5) {
          busyWaits += 1;
          say(job, `⏳ Gemini sigue con otro video; se espera 3 minutos y se vuelve a pedir (${busyWaits}/5).`);
          await pause(3 * 60 * 1000);
          continue;
        }
        // «I'm getting a lot of requests right now. Please try again later» (Video 35, after ~13 videos): Gemini's use
        // is counted in 5-hour windows (each video takes ~4-6 % of one), so the job pauses and asks again every 30
        // minutes for up to 5 hours, the clip's tries untouched; only then it stops as «límite»
        // (Vids at its limit is not waited for: the clip goes to Gemini at once)
        if (kind !== 'VIDS' && isLimit(out) && limitWaits < 10) {
          limitWaits += 1;
          const at = new Date(Date.now() + 30 * 60 * 1000).toLocaleTimeString('es', {
            hour: '2-digit',
            minute: '2-digit',
            timeZone: 'America/New_York',
          });
          say(job, `⏸️ Gemini pide esperar (${String(out.error || '').slice(0, 90)}); se vuelve a pedir a las ${at} (${limitWaits}/10).`);
          await pause(30 * 60 * 1000);
          continue;
        }
        return out;
      }
    };
    // Checked (a real MP4 / picture) and saved with the extension of what it is.
    // For videos (e.g. Google Vids / Flow), keep a temporary rescue copy on disk BEFORE validating/saving so a failure never loses a generated clip.
    const saveChecked = async (subFolder: string, baseName: string, dataUrl: string, kind: 'video' | 'image') => {
      let lastStep = 'parse';
      let bytes = 0;
      let rescuePath = '';
      try {
        const parsed = parseBase64DataUrl(dataUrl);
        let mime = parsed ? parsed.mime : '';
        let clean =
          parsed
            ? mime && parsed.header === mime
              ? dataUrl
              : `data:${mime || (kind === 'video' ? 'video/mp4' : 'image/png')};base64,${parsed.base64}`
            : '';
        if (kind === 'video' && parsed) {
          lastStep = 'write-temp';
          const rescue = saveVideoRescueCopy(path.join(dir, 'vids-tmp'), baseName, Buffer.from(parsed.base64, 'base64'));
          rescuePath = rescue.rescuePath;
          bytes = rescue.bytes;
        }
        // Gemini's pictures may come as WebP: kept as JPG like every other picture of the folder (Vids, the editor)
        if (kind === 'image' && mime === 'image/webp' && parsed) {
          lastStep = 'webp-to-jpg';
          try {
            const tmpDir = path.join(dir, 'webp-tmp');
            fs.mkdirSync(tmpDir, { recursive: true });
            const stem = path.join(tmpDir, `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
            fs.writeFileSync(`${stem}.webp`, Buffer.from(parsed.base64, 'base64'));
            const r = await run(deps.ffmpegPath(), ['-hide_banner', '-nostdin', '-y', '-i', `${stem}.webp`, '-q:v', '2', `${stem}.jpg`]);
            if (r.code === 0 && fs.existsSync(`${stem}.jpg`) && fs.statSync(`${stem}.jpg`).size > 20000) {
              mime = 'image/jpeg';
              clean = `data:image/jpeg;base64,${fs.readFileSync(`${stem}.jpg`).toString('base64')}`;
            }
            for (const f of [`${stem}.webp`, `${stem}.jpg`]) fs.rmSync(f, { force: true });
          } catch {}
        }
        lastStep = 'check-media';
        const bad = checkMedia(clean, kind);
        if (bad) throw new Error(bad);
        const ext = kind === 'video' ? '.mp4' : mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
        lastStep = 'save-asset';
        const saved = await saveAsset(root, subFolder, `${baseName}${ext}`, clean);
        lastStep = 'cleanup-temp';
        removeVideoRescueCopy(rescuePath);
        return { ...saved, fileName: path.basename(saved.savedPath || saved.fileName || `${baseName}${ext}`) };
      } catch (err: any) {
        if (err && typeof err === 'object') {
          err.__videoSaveDiag = { bytes, rssMB: currentRssMB(), lastStep, rescuePath };
        }
        throw err;
      }
    };

    // Every picture goes with the sheets of the characters in it (src/utils/characterSheets.ts), whoever makes it
    const allSheets = characterSheetsOf(doc.references);
    const peopleOf = pictureSheetsOf(doc);
    const tagsOf = (c: any) => [...peopleOf(c), ...peopleOf(c, 'end')].map((x) => x.tag);
    const docClips: any[] = Array.isArray(doc.clips) ? doc.clips : [];
    /** The characters whose face is already in the pictures and clips of the folder. */
    const seenInClips = (alsoMade: (n: number) => boolean = () => false) => {
      const files = listDir(clipsDir);
      return new Set(docClips.filter((c) => ((n) => alsoMade(n) || initialImageOf(files, n) || clipVideoOf(files, n))(Number(c?.clipNumber))).flatMap(tagsOf));
    };
    /** Said once per run: how many of the sheets of its clips there are, and which clips go without theirs. */
    const saySheets = (where: string, clips: any[], there: Set<string>, looked = true) => {
      const wanted = Array.from(new Set(clips.flatMap(tagsOf)));
      const absent = wanted.filter((tag) => !there.has(tag));
      const without = clips.filter((c) => tagsOf(c).some((tag) => absent.includes(tag))).map((c) => Number(c.clipNumber)).sort((a, b) => a - b);
      say(
        job,
        `👤 Fichas de personajes en ${where}: ${wanted.length - absent.length} de ${wanted.length}.${
          absent.length
            ? ` ${looked ? 'No están' : 'No se pudo mirar si están'}: ${absent.map(humanName).join(', ')} (clips ${without.join(', ')}): ahí se pide sin ficha y la cara puede cambiar.`
            : ''
        }`
      );
      if (refCacheOn()) {
        const hasRendered = listDir(clipsDir).some((f) => /\.mp4$/i.test(f));
        const gate = evaluateDocContinuityGate({
          storeRoot: refCacheRoot,
          docId: job.docId,
          docFolder: root,
          references: Array.isArray(doc.references) ? doc.references : [],
          clipTags: clips.map((c) => ({ clipNumber: Number(c.clipNumber), tags: tagsOf(c) })),
          hasExistingRenderedClips: hasRendered,
        });
        if (gate.indexError) {
          say(job, `⚠️ ref-cache (${job.docId}): ${gate.indexError}`);
        } else if (gate.mode === 'strict-hold' && gate.blockedClips.length > 0) {
          say(job, `🛑 Continuidad (compuerta progresiva): ${gate.warningBanner} Clips señalados: ${gate.blockedClips.join(', ')}.`);
        }
      }
    };

    // Single non-waiting warning-only FIFO queue (paso1-antes, 12/27/2026) shared by FLOW_AUTO, GEMINI, VIDS.
    // Strictly 1 consultation at a time, deduplicated by clip, drains as each finishes or Gemini frees up, skips
    // clips that already have a video or were removed from the doc, checks Gemini availability BEFORE stat-ing files
    // (size+mtime only, never reads iCloud videos), single sendOrder in its own parallelNewTab, never blocks any clip.
    interface PreAnimateQueueItem {
      n: number;
      clip: any;
      st: ClipJobState;
      pOpts: { imagePathOverride?: string; imageFileNameOverride?: string; isClosed?: () => boolean };
    }
    let runFinished = false;
    let activePreAnimateCount = 0;
    let preAnimateCooldownTimer: NodeJS.Timeout | null = null;
    const preAnimateSeq = new Map<number, number>();
    const preAnimateAttempted = new Set<string>();
    const preAnimateQueue: PreAnimateQueueItem[] = [];
    const clearPreAnimateCooldownTimer = () => {
      if (preAnimateCooldownTimer) {
        clearTimeout(preAnimateCooldownTimer);
        preAnimateCooldownTimer = null;
      }
    };
    const schedulePreAnimateCooldownWake = () => {
      if (runFinished || stopNow() || preAnimateQueue.length === 0 || preAnimateCooldownTimer) return;
      const waitMs = reviewSemaphore.snapshot().cooldownUntil - Date.now();
      if (waitMs <= 0) return;
      preAnimateCooldownTimer = setTimeout(() => {
        preAnimateCooldownTimer = null;
        drainPreAnimateQueue();
      }, Math.max(50, waitMs + 25));
      preAnimateCooldownTimer.unref?.();
    };
    const pruneClosedPreAnimateQueue = () => {
      for (let i = preAnimateQueue.length - 1; i >= 0; i--) {
        if (preAnimateQueue[i].pOpts.isClosed?.()) preAnimateQueue.splice(i, 1);
      }
    };
    const cancelPendingPreAnimate = (reason = 'Producción terminada.', all = true) => {
      if (all) preAnimateQueue.length = 0;
      else pruneClosedPreAnimateQueue();
      if (preAnimateQueue.length === 0) clearPreAnimateCooldownTimer();
      for (const [id, w] of Array.from(pendingOrders.entries())) {
        if (w.preAnimateDocId === job.docId) settle(id, { ok: false, error: reason });
      }
    };
    const isPreAnimateQueueBusy = (ignoreSelf = false): boolean => {
      if (!ignoreSelf && activePreAnimateCount >= 1) return true;
      const snap = reviewSemaphore.snapshot();
      if (snap.cooldownUntil > Date.now()) return true;
      if (snap.inFlight >= snap.effectiveLimit || snap.queued > 0) return true;
      if (deps.externalGeminiBusyReason?.()) return true;
      for (const w of pendingOrders.values()) {
        if (w.kind === 'REVIEW' && !w.preAnimateDocId) return true;
      }
      return false;
    };
    const readLivePreAnimate = (
      n: number,
      _fallbackClip: any,
      pOpts: PreAnimateQueueItem['pOpts'],
      filesArg?: string[]
    ) => {
      let latestClip: any = null;
      try {
        const liveDoc = peekDoc(job.docId);
        if (!liveDoc || !Array.isArray(liveDoc.clips)) return null;
        latestClip = liveDoc.clips.find((c: any) => Number(c?.clipNumber) === n) || null;
        if (!latestClip) return null;
      } catch {
        return null;
      }
      const files = filesArg ?? listDir(clipsDir);
      if (pOpts.imagePathOverride) {
        const imgPath = pOpts.imagePathOverride;
        const imgFile = pOpts.imageFileNameOverride || path.basename(imgPath);
        const imageHash = fileStatSig(imgPath);
        const prevFile = n > 1 ? clipVideoOf(files, n - 1) : '';
        const prevPath = prevFile ? path.join(clipsDir, prevFile) : '';
        const prevClipHash = prevPath ? fileStatSig(prevPath) : '';
        const videoPrompt = latestClip?.isStaticBroll ? '' : String(latestClip?.videoPrompt || '');
        const imagePrompt = String(latestClip?.imagePrompt || '');
        const narration = clipNarrationText(latestClip);
        const refPaths = refCacheOn()
          ? resolveClipContinuityRefs({
              storeRoot: refCacheRoot,
              docId: job.docId,
              docFolder: root,
              docReferences: Array.isArray(doc.references) ? doc.references : [],
              clip: latestClip,
              extraTags: tagsOf(latestClip),
            }).map((r) => r.filePath)
          : [];
        const fp = refPaths.length
          ? computeContinuityPreAnimateFingerprint({ imageHash, videoPrompt, imagePrompt, narration, prevClipHash, refPaths })
          : computePreAnimateFingerprint({ imageHash, videoPrompt, imagePrompt, narration, prevClipHash });
        return { fp, imageHash, imgFile, imgPath, prevPath, videoPrompt, imagePrompt, narration };
      }
      if (refCacheOn()) {
        const baseRes = clipPreAnimateFingerprint(clipsDir, files, latestClip);
        if (!baseRes) return null;
        const refPaths = resolveClipContinuityRefs({
          storeRoot: refCacheRoot,
          docId: job.docId,
          docFolder: root,
          docReferences: Array.isArray(doc.references) ? doc.references : [],
          clip: latestClip,
          extraTags: tagsOf(latestClip),
        }).map((r) => r.filePath);
        if (!refPaths.length) return baseRes;
        const prevFile = n > 1 ? clipVideoOf(files, n - 1) : '';
        const prevClipHash = prevFile ? fileStatSig(path.join(clipsDir, prevFile)) : '';
        return {
          ...baseRes,
          fp: computeContinuityPreAnimateFingerprint({
            imageHash: baseRes.imageHash,
            videoPrompt: baseRes.videoPrompt,
            imagePrompt: baseRes.imagePrompt,
            narration: baseRes.narration,
            prevClipHash,
            refPaths,
          }),
        };
      }
      return clipPreAnimateFingerprint(clipsDir, files, latestClip);
    };
    const finishPreAnimateQueue = () => {
      runFinished = true;
      clearPreAnimateCooldownTimer();
      if (preAnimateDrainHook === drainPreAnimateQueue) preAnimateDrainHook = null;
      cancelPendingPreAnimate('Producción terminada.', true);
    };
    const startPreAnimateItem = (
      item: PreAnimateQueueItem,
      initial: NonNullable<ReturnType<typeof readLivePreAnimate>>,
      seq: number
    ): void => {
      const { n, st, pOpts } = item;
      void (async () => {
        let preTmp = '';
        try {
          let nbFile: string | null = null;
          if (initial.prevPath) {
            try {
              preTmp = fs.mkdtempSync(path.join(os.tmpdir(), `hm-p1-${n}-`));
              nbFile = await extractPrevClipLastFrame(
                initial.prevPath,
                path.join(preTmp, 'clip_anterior.jpg'),
                deps.ffmpegPath()
              );
            } catch {
              nbFile = null;
            }
          }
          if (stopNow() || runFinished || pOpts.isClosed?.() || preAnimateSeq.get(n) !== seq || job.clips[String(n)] !== st) return;
          if (isPreAnimateQueueBusy(true)) {
            if (!preAnimateQueue.some((q) => q.n === n)) preAnimateQueue.unshift(item);
            schedulePreAnimateCooldownWake();
            return;
          }
          const mid = readLivePreAnimate(n, item.clip, pOpts);
          if (!mid || mid.fp !== initial.fp) {
            if (st.preAnimateCheck) {
              st.preAnimateCheck = undefined;
              saveJob(job);
            }
            return;
          }
          let attach = nbFile && fs.existsSync(nbFile) ? [initial.imgPath, nbFile] : [initial.imgPath];
          let p1Prompt = buildPreAnimateImagePrompt({
            videoPrompt: initial.videoPrompt,
            imagePrompt: initial.imagePrompt,
            narration: initial.narration,
            hasPrevFrame: attach.length > 1,
          });
          if (refCacheOn()) {
            if (!preTmp) preTmp = fs.mkdtempSync(path.join(os.tmpdir(), `hm-p1-${n}-`));
            const strip = await prepareClipRefStrip({
              storeRoot: refCacheRoot,
              docId: job.docId,
              docFolder: root,
              docReferences: Array.isArray(doc.references) ? doc.references : [],
              clip: item.clip,
              extraTags: tagsOf(item.clip),
              outJpgPath: path.join(preTmp, 'tira_refs.jpg'),
              ffmpegBin: deps.ffmpegPath(),
            });
            if (strip.stripPath && refCacheOn()) {
              const sel = selectPreAnimateAttachments({
                initialImagePath: initial.imgPath,
                prevClipLastFramePath: nbFile || undefined,
                refStripPath: strip.stripPath,
              });
              if (sel.paths.length > 0 && refCacheOn()) {
                attach = sel.paths;
                p1Prompt = buildContinuityPreAnimatePrompt({
                  videoPrompt: initial.videoPrompt,
                  imagePrompt: initial.imagePrompt,
                  narration: initial.narration,
                  hasPrevFrame: sel.roles.includes('prev'),
                  refs: strip.refs,
                });
              }
            }
          }
          // Skeptic #3: re-check batch closure, sequence, clip validity, and temp attachment existence right before enqueueing.
          const preAnimateCancelled = () =>
            stopNow() ||
            runFinished ||
            Boolean(pOpts.isClosed?.()) ||
            preAnimateSeq.get(n) !== seq ||
            job.clips[String(n)] !== st ||
            attach.some((p) => !fs.existsSync(p));
          preAnimateAttempted.add(`${n}|${initial.fp}`);
          const t0 = Date.now();
          const p1Res = await sendOrder('REVIEW', job.docId, p1Prompt, attach, IMAGE_REVIEW_TIMEOUT_MS, {
            preferredModel: 'HELIUM',
            thinkingLevel: 'MEDIUM',
            enableHighModel: false,
            enableArgonLow: false,
            enableCarbonLow: false,
            parallelNewTab: true,
            focusTab: false,
            closeTabAfterAnswer: true,
            preAnimate: true,
            preAnimateDocId: job.docId,
            ownerTag: `doc:${job.docId}`,
          }, preAnimateCancelled);
          const ms = Date.now() - t0;
          if (stopNow() || runFinished || pOpts.isClosed?.() || preAnimateSeq.get(n) !== seq || job.clips[String(n)] !== st) return;
          const after = readLivePreAnimate(n, item.clip, pOpts);
          if (!after || !p1Res.ok || !p1Res.text || after.fp !== initial.fp) {
            if (st.preAnimateCheck && (!after || st.preAnimateCheck.hash !== after.fp)) {
              st.preAnimateCheck = undefined;
              saveJob(job);
            }
            return;
          }
          const check = buildNonBlockingPreAnimateResult(p1Res.text, {
            hasPrevFrame: attach.length > 1,
            file: after.imgFile || initial.imgFile,
            hash: initial.fp,
            imageHash: initial.imageHash,
            ms,
          });
          st.preAnimateCheck = check;
          if (check.verdict !== 'ok') {
            const velaTag = check.luzVela === 'fail' ? ' [🕯️ LUZ_VELA: FAIL]' : '';
            say(job, `⚠️ Clip ${n} · aviso previo a animar (no bloqueante)${velaTag}: ${check.summary.slice(0, 220)} (${Math.round(ms / 1000)} s)`);
          } else if (check.luzVela === 'fail') {
            say(job, `🕯️ Clip ${n} · aviso de luz/velas (solo aviso, veredicto ✅): ${check.summary.slice(0, 220)} (${Math.round(ms / 1000)} s)`);
          }
          saveJob(job);
        } catch {
          // Warning-only: never break production.
        } finally {
          activePreAnimateCount = Math.max(0, activePreAnimateCount - 1);
          if (preTmp) {
            try {
              fs.rmSync(preTmp, { recursive: true, force: true });
            } catch {}
          }
          if (!runFinished && !stopNow()) queueMicrotask(() => drainPreAnimateQueue());
        }
      })();
    };
    function drainPreAnimateQueue(): void {
      try {
        // Check Gemini availability FIRST before touching any file metadata.
        if (stopNow() || runFinished) return;
        if (isPreAnimateQueueBusy()) {
          schedulePreAnimateCooldownWake();
          return;
        }
        let filesCache: string[] | null = null;
        const getFiles = () => (filesCache ??= listDir(clipsDir));
        while (preAnimateQueue.length > 0) {
          const item = preAnimateQueue.shift()!;
          const { n, st, pOpts } = item;
          if (pOpts.isClosed?.() || job.clips[String(n)] !== st) continue;
          const files = getFiles();
          const curVideo = clipVideoOf(files, n);
          if (curVideo && !isPendingReplace(st.replaceVideo, clipsDir, curVideo)) continue;
          if (st.video === 'done' || (st.videoAttempts || 0) >= MAX_VIDEO_ATTEMPTS) continue;
          const initial = readLivePreAnimate(n, item.clip, pOpts, files);
          if (!initial || !initial.fp) {
            if (st.preAnimateCheck) {
              st.preAnimateCheck = undefined;
              saveJob(job);
            }
            continue;
          }
          if (st.preAnimateCheck && st.preAnimateCheck.hash !== initial.fp) {
            st.preAnimateCheck = undefined;
            saveJob(job);
          }
          if (st.preAnimateCheck?.hash === initial.fp) continue;
          const attemptKey = `${n}|${initial.fp}`;
          if (preAnimateAttempted.has(attemptKey)) continue;
          activePreAnimateCount += 1;
          const seq = (preAnimateSeq.get(n) || 0) + 1;
          preAnimateSeq.set(n, seq);
          startPreAnimateItem(item, initial, seq);
          return;
        }
      } catch {
        // Warning-only: never break production.
      }
    }
    preAnimateDrainHook = drainPreAnimateQueue;
    const launchPreAnimateCheck = (
      clip: any,
      st: ClipJobState,
      pOpts: { imagePathOverride?: string; imageFileNameOverride?: string; isClosed?: () => boolean } = {}
    ): void => {
      try {
        if (stopNow() || runFinished || pOpts.isClosed?.()) return;
        const n = Number(clip?.clipNumber);
        const existingIdx = preAnimateQueue.findIndex((q) => q.n === n);
        if (existingIdx >= 0) preAnimateQueue[existingIdx] = { n, clip, st, pOpts };
        else preAnimateQueue.push({ n, clip, st, pOpts });
        drainPreAnimateQueue();
      } catch {}
    };

    // ---- «Flow (automático)» via Chrome DevTools Protocol (CDP), ZERO Chrome extension on flow.google.com ----
    if (job.engine === 'FLOW_AUTO') {
      const safeDocKey = job.docId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const flowTmpDir = path.join(dir, 'flow-tmp', safeDocKey);
      const flowDlDir = path.join(dir, 'flow-downloads', safeDocKey);
      fs.mkdirSync(flowTmpDir, { recursive: true });
      fs.mkdirSync(flowDlDir, { recursive: true });
      const flowAspect: '16:9' | '9:16' =
        String(doc.productionType || '').toUpperCase().includes('9X16') ||
        String(doc.promptConfig?.SUB_OPCION_REELS || '').toUpperCase() === '9X16'
          ? '9:16'
          : '16:9';
      const fallbackSec = String(doc.clipDurationMode || '') === '8_SEGUNDOS' ? 8 : 10;
      const imageCheckOn = Boolean(opts.review);
      const stats = (job.imageCheckStats = job.imageCheckStats || { checked: 0, rejected: 0, remade: 0, gaveUp: 0, ms: 0, waitMs: 0 });

      const writeTempImageFromDataUrl = async (dataUrl: string, stem: string): Promise<string> => {
        const parsed = parseBase64DataUrl(dataUrl);
        if (!parsed) return '';
        const mime = parsed.mime;
        const ext = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
        const rawPath = path.join(flowTmpDir, `${stem}${ext}`);
        fs.writeFileSync(rawPath, Buffer.from(parsed.base64, 'base64'));
        if (ext === '.webp') {
          const jpgPath = path.join(flowTmpDir, `${stem}.jpg`);
          const r = await run(deps.ffmpegPath(), ['-hide_banner', '-nostdin', '-y', '-i', rawPath, '-q:v', '2', jpgPath]);
          fs.rmSync(rawPath, { force: true });
          if (r.code === 0 && fs.existsSync(jpgPath) && fs.statSync(jpgPath).size > 5000) return jpgPath;
          return '';
        }
        return rawPath;
      };

      say(
        job,
        '🌐 Conectando con Google Flow en Chrome vía CDP (sin extensión) — si Chrome muestra «Permitir depuración remota», pulsa Permitir una sola vez…'
      );
      const flowLaneClaim = deps.acquireFlowLane
        ? deps.acquireFlowLane(`flow-doc:${job.docId}`, { isAlive: () => activeDocId === job.docId })
        : { ok: true, release: () => {} };
      if (!flowLaneClaim.ok) {
        halted = true;
        job.phase = 'error';
        job.lastError = `Google Flow está ocupado (${flowLaneClaim.busyReason || 'otro trabajo en curso'}). Vuelve a intentarlo cuando termine.`;
        say(job, `⚠️ ${job.lastError}`);
        return;
      }
      const driver = await FlowCdpDriver.open(deps.dataDir, { keepBehind: Boolean(deps.closeIdleFlowChrome) && flowAutoCloseOn() });
      // The scenes with two pictures must cost nothing, and their step says no when Flow asks: in a documentary that has
      // any, or that is to have them (they may come later, or without their ending picture), whatever this run is going to
      // make, the orders that may spend are approved one at a time. «Always approve in project» would stop Flow from
      // asking in this project for good.
      driver.approveOnce =
        asksForCloseUps(doc, isCinemaDirectionV2Doc(doc?.promptConfig)) ||
        asksForCameraTurns(doc, isCinemaDirectionV2Doc(doc?.promptConfig)) ||
        (Array.isArray(doc.clips) ? doc.clips : []).some(
          (c: any) =>
            isFramePairClip(c) ||
            decideClipVideoRoute({
              clip: c,
              docFlowVideoEngine: doc.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER',
              references: doc.references,
            }).isPeopleClip
        );
      // Gemini looks at each picture next to the sheets it was made with. A sheet is brought once per run ('' = it did not come).
      // Skeptic #1 & #3: permanent files from ref-cache/04_Referencias are NEVER added to the temp cleanup set,
      // and cached entries are immediately invalidated if the hot switch is turned off mid-run.
      const sheetFiles = createSheetFileTracker();
      const sheetsToReview = async (list: PictureSheet[]) => {
        if (!refCacheOn()) sheetFiles.invalidateCachedEntries();
        const out: Array<{ who: string; file: string }> = [];
        for (const { tag, who } of list) {
          if (!sheetFiles.has(tag)) {
            if (refCacheOn()) {
              const cached = resolveRefFile({
                storeRoot: refCacheRoot,
                docId: job.docId,
                tag,
                docFolder: root,
                preferCache: true,
              });
              if (cached.ok && cached.filePath && refCacheOn()) {
                sheetFiles.setCached(tag, cached.filePath);
              }
            }
            if (!sheetFiles.has(tag)) {
              const dataUrl = await driver.fetchMediaImageDataUrl(tag, job.flowProjectUrl).catch(() => '');
              if (dataUrl && refCacheOn()) {
                const refMeta = (Array.isArray(doc.references) ? doc.references : []).find(
                  (r: any) => `@${String(r?.tag || '').trim().replace(/^@+/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_')}`.toLowerCase() === tag.toLowerCase()
                );
                const saved = await persistDataUrlRefToCache({
                  storeRoot: refCacheRoot,
                  docId: job.docId,
                  tag,
                  category: refMeta?.category,
                  source: 'flow',
                  dataUrl,
                  ffmpegBin: deps.ffmpegPath(),
                });
                if (saved.ok && saved.filePath && refCacheOn()) {
                  sheetFiles.setCached(tag, saved.filePath);
                } else if (saved.error && !saved.skippedManual) {
                  say(job, `⚠️ ref-cache (${tag}): ${saved.error}`);
                }
              }
              if (!sheetFiles.has(tag)) {
                sheetFiles.setTemp(tag, dataUrl ? await writeTempImageFromDataUrl(dataUrl, `ficha_${tag.slice(1)}`) : '');
              }
              if (!sheetFiles.get(tag)) say(job, `⚠️ No se pudo traer de Flow la ficha de ${humanName(tag)}: Gemini revisa sus imágenes sin compararlas con ella.`);
            }
          }
          const file = sheetFiles.get(tag);
          if (file) out.push({ who, file });
        }
        return out;
      };
      try {
        await driver.attachToFlowTab(job.flowProjectUrl);
        const proj = await driver.ensureProject(String(doc.title || job.docId), flowAspect, job.flowProjectUrl);
        if (proj.blocked?.blocked) {
          halted = true;
          job.phase = 'error';
          job.lastError = proj.blocked.reason;
          say(job, `⚠️ ${proj.blocked.reason} Complétalo en Chrome y pulsa «Retomar».`);
          return;
        }
        if (proj.projectUrl) job.flowProjectUrl = proj.projectUrl;
        if (proj.chatUrl) job.flowChatUrl = proj.chatUrl;
        saveJob(job);

        // ---- Etapa 4 (Flow Auto): @Referencias en lotes de hasta 10 + revisión Gemini + delete-on-redo ----
        /** Which of these sheets are in the project, made again or not; null when it could not be looked at. */
        const sheetsThere = (tags: string[]) =>
          driver.findExistingMediaNames(tags, { projectUrl: job.flowProjectUrl }).then((r) => (r.old ? new Set([...r.found, ...r.old]) : r.found), () => null);
        /**
         * What a wait did not see, and never came: whether what there was before under that name is still there, and what to
         * tell the user (Flow's filter). Nothing while something is on its way, or when it cannot be looked at.
         */
        const neverCame = async (wait?: { missing?: string[]; filter?: string }) => {
          const lost = new Map<string, { old: boolean; why: string }>();
          const names = wait?.missing || [];
          const seen = names.length && !stopNow() ? await driver.findExistingMediaNames(names, { projectUrl: job.flowProjectUrl }).catch(() => null) : null;
          if (!seen || seen.activePercentCount) return lost;
          for (const name of names) if (!seen.found.has(name)) lost.set(name, { old: Boolean(seen.old?.has(name)), why: wait?.filter || seen.filter || '' });
          return lost;
        };
        // `only`: the sheets that a run of clips finds missing
        const makeFlowRefs = async (only?: string[]): Promise<void> => {
          job.phase = 'refs';
          const allRefs: Array<{ tag: string; prompt: string; category: string }> = (Array.isArray(doc.references) ? doc.references : [])
            .map((r: any) => ({
              tag: `@${String(r?.tag || '').trim().replace(/^@+/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_')}`,
              prompt: cleanFlowPrompt(String(r?.prompt || '')),
              category: String(r?.category || ''),
            }))
            .filter((r) => r.tag.length > 1 && r.prompt.length >= 20);

          const unmade = allRefs.filter((r) => (only ? only.includes(r.tag) : job.refs[r.tag]?.status !== 'done'));
          // The state of a production can start over while its project keeps the sheets: a second one with the same name would
          // leave two faces under one name
          const there = unmade.length ? await sheetsThere(unmade.map((r) => r.tag)) : null;
          for (const tag of there || []) job.refs[tag] = { tag, status: 'done', note: 'Ya estaba en el proyecto de Flow.', updatedAt: Date.now() };
          if (there?.size) say(job, `♻️ ${there.size} @Referencia(s) ya están en el proyecto de Flow: no se piden otra vez.`);
          const pendingRefs = unmade.filter((r) => !there?.has(r.tag));
          const refBatches = chunkFlowBatch(pendingRefs, 10);
          for (let bi = 0; bi < refBatches.length; bi++) {
            if (stopNow()) return;
            const batch = refBatches[bi];
            for (const r of batch) {
              job.refs[r.tag] = { tag: r.tag, status: 'working', updatedAt: Date.now() };
            }
            job.current = { kind: 'ref', tag: `${batch[0].tag} (+${batch.length - 1})`, since: Date.now() };
            say(job, `🖼️ Flow (Nano Banana 3 · 0 cr): generando lote ${bi + 1}/${refBatches.length} de @Referencias (${batch.length} hojas 6-Views)…`);
            const sendRes = await driver.sendPromptAndWait(buildFlowRefsBatchPrompt(batch, flowAspect), {
              timeoutMs: 6 * 60 * 1000,
              shouldStop: stopNow,
            });
            if (sendRes.blocked) {
              halted = true;
              job.phase = 'error';
              job.lastError = sendRes.blockedReason || 'Google Flow pidió verificación en Chrome.';
              say(job, `⚠️ ${job.lastError} Complétalo en Chrome y pulsa «Retomar».`);
              return;
            }
            if (!sendRes.ok) {
              for (const r of batch) {
                job.refs[r.tag] = { tag: r.tag, status: 'error', note: sendRes.error || 'Fallo en Flow', updatedAt: Date.now() };
              }
              say(job, `⚠️ Lote ${bi + 1} de @Referencias: ${sendRes.error || 'no respondió Flow'}`);
              continue;
            }
            if (sendRes.projectUrl) job.flowProjectUrl = sendRes.projectUrl;
            if (sendRes.chatUrl) job.flowChatUrl = sendRes.chatUrl;
            // Flow answers before its pictures are finished (the very next order of a run of clips names these), and one
            // that its filter blocked is not ready
            const made = await driver.waitForMediaItemsReady(batch.map((r) => r.tag), { projectUrl: job.flowProjectUrl, timeoutMs: 6 * 60 * 1000, shouldStop: stopNow });
            for (const [tag, { why }] of await neverCame(made)) {
              job.refs[tag] = { tag, status: 'error', note: `Flow no hizo esta ficha. ${why}`.trim(), updatedAt: Date.now() };
              say(job, `⚠️ ${tag}: ${job.refs[tag].note}`);
            }
            const came = batch.filter((r) => job.refs[r.tag].status !== 'error');

            // Optional Gemini visual audit of each newly generated @Referencia (temp only; never saved to 04_Referencias)
            if (imageCheckOn && !imageChecksOff()) {
              let toAudit = [...came];
              for (let round = 0; round < MAX_IMAGE_CHECKS && toAudit.length > 0; round++) {
                if (stopNow()) return;
                const failedRedo: Array<{ ref: (typeof batch)[number]; reason: string }> = [];
                for (const r of toAudit) {
                  if (stopNow()) return;
                  const dataUrl = await driver.fetchMediaImageDataUrl(r.tag, job.flowProjectUrl);
                  if (!dataUrl) continue;
                  const tmpFile = await writeTempImageFromDataUrl(dataUrl, `ref_${r.tag.slice(1)}_r${round}`);
                  if (!tmpFile) continue;
                  try {
                    say(job, `🔎 Gemini revisa @Referencia ${r.tag} (intento ${round + 1}/${MAX_IMAGE_CHECKS})…`);
                    const prompt = imageReviewPrompt({
                      what:
                        r.category === 'entorno_hero'
                          ? 'una placa maestra de un solo fotograma (sin cuadrícula ni varias vistas) de un entorno o una nave, referencia para un documental histórico'
                          : 'una hoja de referencia histórica de 6 vistas (cuadrícula 3×2, 16:9) para un documental',
                      imagePrompt: r.prompt,
                      videoPrompt: '',
                      refNames: [],
                    });
                    const rev = await orderWithPatience('REVIEW', prompt, [tmpFile], IMAGE_REVIEW_TIMEOUT_MS);
                    if (rev.ok && rev.text) {
                      const parsed = parseImageReview(rev.text);
                      const icon = parsed.verdict === 'ok' ? '✅' : parsed.verdict === 'warn' ? '⚠️' : '❌';
                      say(job, `${icon} ${r.tag}: ${parsed.summary.slice(0, 180)}`);
                      if (parsed.verdict === 'bad') {
                        failedRedo.push({ ref: r, reason: redoReasonFrom(parsed) });
                      } else {
                        job.refs[r.tag] = { tag: r.tag, status: 'done', note: parsed.summary.slice(0, 200), updatedAt: Date.now() };
                        if (refCacheOn()) {
                          const saved = await persistFileRefToCache({
                            storeRoot: refCacheRoot,
                            docId: job.docId,
                            tag: r.tag,
                            category: r.category,
                            source: 'flow',
                            sourcePath: tmpFile,
                            ffmpegBin: deps.ffmpegPath(),
                          });
                          if (saved.ok && saved.filePath && refCacheOn()) sheetFiles.setCached(r.tag, saved.filePath);
                          else if (saved.error && !saved.skippedManual) say(job, `⚠️ ref-cache (${r.tag}): ${saved.error}`);
                        }
                      }
                    }
                  } finally {
                    fs.rmSync(tmpFile, { force: true });
                  }
                }
                if (failedRedo.length === 0 || round >= MAX_IMAGE_CHECKS - 1) {
                  for (const item of failedRedo) {
                    job.refs[item.ref.tag] = { tag: item.ref.tag, status: 'done', note: `⚠️ ${item.reason.slice(0, 180)}`, updatedAt: Date.now() };
                  }
                  break;
                }
                for (const item of failedRedo) sheetFiles.delete(item.ref.tag);
                say(job, `🔁 Flow: borrando ${failedRedo.length} @Referencia(s) con ❌ y regenerando con Nano Banana 3 (0 cr)…`);
                const redoPrompt = buildFlowDeleteAndRedoPrompt(
                  failedRedo.map((x) => ({
                    oldName: x.ref.tag,
                    kind: 'ref' as const,
                    fixReason: x.reason,
                    prompt: x.ref.prompt,
                    modelLabel: 'Nano Banana 3',
                  })),
                  flowAspect
                );
                const again = failedRedo.map((x) => x.ref.tag);
                const redoRes = await driver.sendPromptAndWait(redoPrompt, { timeoutMs: 6 * 60 * 1000, shouldStop: stopNow, again, projectUrl: job.flowProjectUrl });
                if (redoRes.blocked) {
                  halted = true;
                  job.phase = 'error';
                  job.lastError = redoRes.blockedReason || 'Google Flow pidió verificación en Chrome.';
                  say(job, `⚠️ ${job.lastError}`);
                  return;
                }
                const redone = await driver.waitForMediaItemsReady(again, { projectUrl: job.flowProjectUrl, timeoutMs: 6 * 60 * 1000, shouldStop: stopNow });
                const notRedone = await neverCame(redone);
                // the one that is there is the one that was turned down: it is not looked at again as if it were another
                for (const x of failedRedo) {
                  const gone = notRedone.get(x.ref.tag);
                  if (!gone) continue;
                  job.refs[x.ref.tag] = {
                    tag: x.ref.tag,
                    status: gone.old ? 'done' : 'error',
                    note: `⚠️ ${x.reason.slice(0, 180)} Flow no hizo otra${gone.old ? ' y se queda esta' : ''}. ${gone.why}`.trim(),
                    updatedAt: Date.now(),
                  };
                  say(job, `⚠️ ${x.ref.tag}: ${job.refs[x.ref.tag].note}`);
                }
                toAudit = failedRedo.map((x) => x.ref).filter((r) => !notRedone.has(r.tag));
              }
            } else {
              for (const r of came) {
                job.refs[r.tag] = { tag: r.tag, status: 'done', note: 'Creada en Flow (Nano Banana 3 · 0 cr)', updatedAt: Date.now() };
                if (refCacheOn() && !imageChecksOff()) {
                  const dataUrl = await driver.fetchMediaImageDataUrl(r.tag, job.flowProjectUrl).catch(() => '');
                  if (dataUrl) {
                    const saved = await persistDataUrlRefToCache({
                      storeRoot: refCacheRoot,
                      docId: job.docId,
                      tag: r.tag,
                      category: r.category,
                      source: 'flow',
                      dataUrl,
                      ffmpegBin: deps.ffmpegPath(),
                    });
                    if (saved.ok && saved.filePath && refCacheOn()) sheetFiles.setCached(r.tag, saved.filePath);
                    else if (saved.error && !saved.skippedManual) say(job, `⚠️ ref-cache (${r.tag}): ${saved.error}`);
                  }
                }
              }
            }
            saveJob(job);
            say(job, `✅ Lote ${bi + 1}/${refBatches.length} de @Referencias listo en Flow (${came.length} hojas).`);
          }
        };
        if (opts.scope !== 'clips') {
          await makeFlowRefs();
          if (stopNow() || opts.scope === 'refs') return;
        }

        // ---- Etapa 6 (Flow Auto): Lotes cerrados de hasta 10 clips ----
        // Por cada lote de 10: (1) 10 imágenes iniciales en Nano Banana 3 -> (2) revisión Gemini + delete/redo hasta ✅
        // -> (3) videos separados (Lower Priority sin personas / Omni 1.2 Flash con personas) -> (4) descarga 1080p + revisión Gemini + delete/redo -> siguiente lote
        job.phase = 'clips';
        const eligibleAll: any[] = (Array.isArray(doc.clips) ? doc.clips : [])
          .filter((c: any) => Number(c?.clipNumber) > 0)
          .sort((a: any, b: any) => Number(a.clipNumber) - Number(b.clipNumber))
          .filter((c: any) => {
            const n = Number(c.clipNumber);
            if (opts.fromClip && n < opts.fromClip) return false;
            if (opts.onlyClips && opts.onlyClips.length && !opts.onlyClips.includes(n)) return false;
            if (c.brollOrigin === 'archive' && c.archiveStatus === 'found') return false;
            return cleanFlowPrompt(c.imagePrompt).length > 20;
          });
        // CINEMA_DIRECTION_V2 (12/23/2026): a «portal» scene is two still plates and never a Flow video. It stays out
        // of the batches and has its own step below. A documentary without portals: the same list as before.
        const portalClips: any[] = eligibleAll.filter((c: any) => isPortalClip(c));
        // Scenes with a starting AND an ending picture, the camera turns above all (12/24/2026): out of the batches too,
        // in the last step below. A file named «giros-apagados» in this folder leaves them in the batches, made from
        // their starting picture alone, without a restart.
        const pairsOn = !fs.existsSync(path.join(dir, 'giros-apagados'));
        const allPairs: any[] = pairsOn ? eligibleAll.filter((c: any) => isFramePairClip(c)) : [];
        const pairClips = allPairs.filter((c) => !turnOfSomebodyIdle(c));
        const eligible: any[] = eligibleAll.filter((c: any) => !isPortalClip(c) && !allPairs.includes(c));

        const stateOf = (clip: any): ClipJobState => {
          const n = Number(clip.clipNumber);
          const st: ClipJobState = job.clips[String(n)] || {
            n,
            image: 'pending',
            video: 'pending',
            imageAttempts: 0,
            videoAttempts: 0,
            updatedAt: Date.now(),
          };
          hydrateClipIdentity(job, clip, st);
          job.clips[String(n)] = st;
          return st;
        };

        const clipIsFinished = (clip: any, st: ClipJobState) => {
          const v = clipVideoOf(listDir(clipsDir), Number(clip.clipNumber));
          if (!v) return false;
          if (isPendingReplace(st.replaceVideo, clipsDir, v)) return false;
          if (st.videoFile === v && (st.videoAttempts || 0) > 0 && opts.review && !st.review && !clip.isStaticBroll) return false;
          st.video = 'done';
          st.videoFile = v;
          st.image = 'done';
          // in the folder for good (made by another engine, or put there by hand): nothing is asked of Flow for it any more
          // (a scene with two pictures keeps its own marks, see server/turnScenes.ts)
          if (!isFramePairClip(clip)) st.redoAsked = st.redoPictures = st.redoReason = st.redoSent = undefined;
          return true;
        };

        // A turn whose ending picture never came is not sent with its starting one alone: Flow would turn the person and
        // not the camera, and with somebody in it that is the model that spends credits
        const unfinished = eligible.filter((c) => !clipIsFinished(c, stateOf(c)));
        const noEnding = unfinished.filter((c) => turnWithoutEnding(doc, c));
        // (nor the ones around somebody who does nothing: the scene has to be written again)
        noEnding.push(...allPairs.filter((c) => !pairClips.includes(c) && !clipIsFinished(c, stateOf(c))));
        for (const c of noEnding) {
          const st = stateOf(c);
          st.video = 'error';
          st.note = turnWaits(doc, c);
          st.updatedAt = Date.now();
          say(job, `⚠️ Clip ${Number(c.clipNumber)}: ${st.note}`);
        }
        if (noEnding.length) saveJob(job);
        const pendingClips = unfinished.filter((c) => !noEnding.includes(c));
        const clipBatches = chunkFlowBatch(pendingClips, 10);
        // Only the sheets that are in this Flow project are named: nobody is told to look for a picture that does not exist
        let sheetsInFlow = new Set<string>();
        const sheetsOf = (c: any, side: 'start' | 'end' = 'start') => (stateOf(c).noSheet ? [] : peopleOf(c, side).filter((x) => sheetsInFlow.has(x.tag)));
        const filesNow = listDir(clipsDir);
        const notMade = (c: any) => {
          const v = clipVideoOf(filesNow, Number(c.clipNumber));
          return !v || isPendingReplace(stateOf(c).replaceVideo, clipsDir, v);
        };
        const withPeople = [...pendingClips, ...[...portalClips, ...pairClips].filter(notMade)].filter((c) => tagsOf(c).length);
        const wantedSheets = Array.from(new Set(withPeople.flatMap(tagsOf)));
        if (wantedSheets.length) {
          // once per run, and it takes a while: they are the oldest pictures of the project, at the very end of All media
          say(job, `👤 Mirando si están en Flow las fichas de ${wantedSheets.length} personaje(s)…`);
          const seen = await sheetsThere(wantedSheets);
          if (stopNow()) return;
          if (seen) {
            // A character nobody has seen yet gets the sheet now (0 credits). One who is in clips already made does not: a
            // sheet made today would bring another face
            const known = seenInClips((n) => job.clips[String(n)]?.image === 'done');
            const toMake = wantedSheets.filter((tag) => !seen.has(tag) && !known.has(tag));
            if (toMake.length) {
              say(job, `👤 Faltan en Flow las fichas de ${toMake.map(humanName).join(', ')}, que todavía no salen en ningún clip: se crean ahora (0 cr)…`);
              await makeFlowRefs(toMake);
              if (stopNow()) return;
              job.phase = 'clips';
              for (const tag of (await sheetsThere(toMake)) || toMake.filter((t) => job.refs[t]?.status === 'done')) seen.add(tag);
            }
            for (const tag of wantedSheets) {
              const there = seen.has(tag);
              const status = job.refs[tag]?.status;
              if (status && there === (status === 'done')) continue;
              job.refs[tag] = { tag, status: there ? 'done' : 'pending', note: `${there ? 'Está' : 'No está'} en el proyecto de Flow.`, updatedAt: Date.now() };
            }
          }
          // … and if the project could not be looked at, the ones this production made in it (one with a file is Gemini's)
          sheetsInFlow = seen || new Set(wantedSheets.filter((tag) => job.refs[tag]?.status === 'done' && !job.refs[tag].file));
          saySheets('Flow', withPeople, sheetsInFlow, Boolean(seen));
          saveJob(job);
        }
        type AskedPicture = { clip: any; name: string; side: 'start' | 'end' };
        /**
         * The pictures of an order that did not come, when any of them was asked for with a sheet. If nothing of it came, or
         * others without one are missing too, it was the order and not the sheets: they are asked for once more as they were.
         * The ones with a sheet that are still missing are asked for without it, and their clips say so: a sheet that Flow
         * refuses must not leave a scene without its picture, for its video would be asked for all the same.
         */
        const askAgain = async (asked: AskedPicture[], missing: string[] | undefined, order: (names: Set<string>) => string): Promise<void> => {
          const withSheet = (list: AskedPicture[]) => list.filter((x) => sheetsOf(x.clip, x.side).length);
          /** … and is still there as it was turned down: it leaves first, or there would be two and the video could start from it */
          let old: Set<string> | undefined;
          // the wait may have run out of time with some of them there, or on their way
          const stillMissing = async (list: AskedPicture[]): Promise<AskedPicture[]> => {
            const seen = stopNow() ? null : await driver.findExistingMediaNames(list.map((x) => x.name), { projectUrl: job.flowProjectUrl }).catch(() => null);
            old = seen?.old;
            return seen && !seen.activePercentCount ? list.filter((x) => !seen.found.has(x.name)) : [];
          };
          const send = async (list: AskedPicture[]): Promise<AskedPicture[]> => {
            const names = list.map((x) => x.name);
            const leave = names.filter((n) => old?.has(n));
            const text = order(new Set(names));
            const r = await driver.sendPromptAndWait(leave.length ? `${flowDeleteFirst(leave)}\n${text}` : text, { timeoutMs: 7 * 60 * 1000, shouldStop: stopNow });
            if (r.blocked) {
              halted = true;
              job.phase = 'error';
              job.lastError = r.blockedReason || 'Google Flow pidió verificación en Chrome.';
              say(job, `⚠️ ${job.lastError}`);
              return [];
            }
            if (r.ok) await driver.waitForMediaItemsReady(names, { projectUrl: job.flowProjectUrl, timeoutMs: 6 * 60 * 1000, shouldStop: stopNow });
            return stillMissing(list);
          };
          const clipsOf = (list: AskedPicture[]) => Array.from(new Set(list.map((x) => Number(x.clip.clipNumber)))).join(', ');
          if (!withSheet(asked).some((x) => missing?.includes(x.name))) return;
          let gone = await stillMissing(asked);
          if (withSheet(gone).length && (gone.length === asked.length || withSheet(gone).length < gone.length)) {
            say(job, `🔁 Flow no hizo ${gone.length} imagen(es) de ese pedido (clips ${clipsOf(gone)}): se piden otra vez igual (Nano Banana 3 · 0 cr)…`);
            gone = await send(gone);
          }
          const left = withSheet(gone);
          if (!left.length || stopNow()) return;
          for (const x of left) Object.assign(stateOf(x.clip), { noSheet: true, note: NO_SHEET_NOTE });
          say(job, `🔁 Flow no hizo ${left.length} imagen(es) con la ficha de su personaje (clips ${clipsOf(left)}): se piden otra vez sin ella (Nano Banana 3 · 0 cr)…`);
          const never = await send(left);
          // not even without it: it was not for the sheet, and no picture of those clips was made without one
          const came = new Set(left.filter((x) => !never.includes(x)).map((x) => x.clip));
          for (const x of never) if (!came.has(x.clip)) Object.assign(stateOf(x.clip), { noSheet: undefined, note: '' });
          if (never.length) say(job, `⚠️ Tampoco salieron sin la ficha: clips ${clipsOf(never)}.`);
          saveJob(job);
        };
        /** … the starting pictures and B-Rolls of an order, by the names that its wait did not find. */
        const startsAgain = (clips: any[], missing: string[] | undefined): Promise<void> => {
          const asked = clips.map((c) => ({ clip: c, name: flowInitialImageName(Number(c.clipNumber), flowAspect, Boolean(c.isStaticBroll)), side: 'start' as const }));
          return askAgain(asked, missing, (names) =>
            buildFlowInitialImagesBatchPrompt(
              asked.filter((x) => names.has(x.name)).map(({ clip: c }) => ({ clipNumber: Number(c.clipNumber), imagePrompt: cleanFlowPrompt(c.imagePrompt), isStaticBroll: Boolean(c.isStaticBroll), sheets: sheetsOf(c) })),
              flowAspect
            )
          );
        };
        const pictureName = (c: any) => flowInitialImageName(Number(c.clipNumber), flowAspect, Boolean(c.isStaticBroll));
        /** What the user is told of a picture that Flow did not make: it must outlive the saving of its clip. */
        const pictureNotes = new Map<number, string>();
        /** Of the pictures of some clips, after a wait, the ones that never came. `again`: they were to take the place of others. */
        const lostPictures = async (clips: any[], wait: { missing?: string[]; filter?: string } | undefined, again = false): Promise<Set<number>> => {
          const lost = await neverCame(wait);
          const nums = new Set<number>();
          for (const c of clips) {
            const n = Number(c.clipNumber);
            const gone = lost.get(pictureName(c));
            pictureNotes.delete(n);
            if (!gone) continue;
            nums.add(n);
            if (!again && !gone.why) continue;
            const note = `${again ? `Flow no hizo otra imagen inicial${gone.old ? ' y se queda la que había' : ''}.` : 'Flow no hizo su imagen.'} ${gone.why}`.trim();
            pictureNotes.set(n, note);
            stateOf(c).note = noteWithSheet(stateOf(c), note);
            say(job, `⚠️ Clip ${n}: ${note}`);
          }
          if (nums.size) saveJob(job);
          return nums;
        };
        // Batches whose Inicial_N images (0 cr) were already sent to Flow while the prior batch was upscaling: the ones asked for
        const preGeneratedImgBatches = new Map<number, string[]>();
        /** … and what Flow's filter blocked of them, read before another order went out (each order starts that count again) */
        const aheadFilter = new Map<number, string>();
        // Persists across batches: if Vids hits its rate limit in batch 1, later batches skip Vids without hammering it.
        let vidsUnavailableReason = '';

        for (let bi = 0; bi < clipBatches.length; bi++) {
          if (stopNow()) return;
          const batch = clipBatches[bi];
          const batchNums = batch.map((c) => Number(c.clipNumber));
          const rangeLabel = `Clips ${batchNums[0]}–${batchNums[batchNums.length - 1]}`;
          const tempImgFiles = new Map<number, string>();
          const stagedVidsCandidates = new Map<number, { tmpPath: string; fileNameBase: string; dataUrl: string }>();
          const vidsMissingFreshImg = new Set<number>();
          const setBatchTempImage = (cn: number, freshTmp: string) => {
            const prevTmp = tempImgFiles.get(cn);
            if (prevTmp && prevTmp !== freshTmp) {
              try {
                fs.rmSync(prevTmp, { force: true });
              } catch {}
            }
            tempImgFiles.set(cn, freshTmp);
          };
          const clearBatchTempImage = (cn: number) => {
            const prevTmp = tempImgFiles.get(cn);
            if (prevTmp) {
              try {
                fs.rmSync(prevTmp, { force: true });
              } catch {}
            }
            tempImgFiles.delete(cn);
          };
          let batchClosed = false;
          activeFlowTempImages.set(job.docId, tempImgFiles);

          try {
            // STEP A: Generate up to 10 initial / B-roll images in Flow (Nano Banana 3, 0 cr),
            // reusing any images ALREADY present in All media (zero duplicate work on resume) and waiting until
            // Flow actually finishes rendering all expected tiles before Gemini reviews them.
            const expectedImgNames = batch.map((c) => flowInitialImageName(Number(c.clipNumber), flowAspect, Boolean(c.isStaticBroll)));
            const askedAgain = (st: ClipJobState) => st.redoReason || 'El usuario pidió otra versión de este clip.';
            /** A clip of which what Flow has is to be deleted and made again: for the ❌ of its review, or «Rehacer» by hand. */
            const asksAgain = (st: ClipJobState) => (Boolean(st.replaceVideo) && st.review?.verdict === 'bad') || Boolean(st.redoAsked);
            // Once the order that makes it again is out, what Flow has is the new one, or it is making it. A run that stops
            // before that one is saved only has to bring it, not to delete it and pay for another: what asked for it waits
            // in `redoSent` …
            const madeAgain = (st: ClipJobState) => {
              st.redoSent = { ...st.redoSent, ...(st.review ? { review: st.review } : {}), ...(st.redoAsked ? { redoAsked: true } : {}) };
              st.redoAsked = undefined;
              st.review = undefined;
            };
            // … and is put back as it was when the order did not go out, or when Flow did not make the new one: the next run asks
            const notMadeAgain = (st: ClipJobState) => {
              const sent = st.redoSent;
              if (!sent) return;
              st.redoSent = undefined;
              if (sent.review) st.review = sent.review;
              if (sent.redoAsked) st.redoAsked = true;
            };
            /**
             * An order that makes clips again. What asked for them is put aside and written BEFORE it goes: the run can be cut
             * (a restart, an error half way) while Flow answers, and then nobody knows whether Flow has it. It is taken as
             * sent: the next run brings what Flow has, the bytes tell whether it is another take, and nothing is paid twice.
             * Flow has it from the moment it goes out, whatever comes after («Parar», a check to pass, a late answer: `sent`).
             */
            const sendAgain = async <R extends { ok: boolean; sent?: boolean }>(clips: any[], send: () => Promise<R>): Promise<R> => {
              for (const c of clips) madeAgain(stateOf(c));
              saveJob(job);
              const r = await send();
              if (!r.ok && !r.sent) for (const c of clips) notMadeAgain(stateOf(c));
              return r;
            };
            /** clips left out of this batch: the new picture that «Rehacer imagen y video» asked for is not in Flow (see below) */
            const held = new Set<number>();
            /**
             * «Rehacer imagen y video»: of the pictures just asked for, the ones that are in Flow are not asked to be deleted
             * again. The clips of the others are left out of this batch with all that was asked: no video is made from the
             * picture that was to go, nor from none; the clip of the folder stays; and the next run asks again.
             */
            const newPictures = async (clips: any[], wait: { missing?: string[] } | undefined, lost: Set<number>): Promise<void> => {
              const asked = clips.filter((c) => stateOf(c).redoPictures);
              // (stopped half way, nobody knows: a picture costs nothing, and the next run asks for it again)
              if (!asked.length || stopNow()) return;
              // what that wait did not see and nobody says never came: asked for once more without its sheet, late, or not looked at
              const unsure = asked.filter((c) => wait?.missing?.includes(pictureName(c)) && !lost.has(Number(c.clipNumber)));
              const seen = unsure.length ? await driver.findExistingMediaNames(unsure.map(pictureName), { projectUrl: job.flowProjectUrl }).catch(() => null) : null;
              for (const c of asked) {
                const n = Number(c.clipNumber);
                const st = stateOf(c);
                const unseen = unsure.includes(c) && !seen?.found.has(pictureName(c));
                if (!lost.has(n) && !unseen) {
                  st.redoPictures = undefined;
                  continue;
                }
                held.add(n);
                st.image = 'error';
                // (the clip of the folder, known as the one there is: after «Rehacer» nothing was known of it, and the list
                // would show nothing of this)
                if (st.replaceVideo && !st.videoFile) st.videoFile = st.replaceVideo.file;
                if (pictureNotes.has(n)) continue;
                st.note = noteWithSheet(st, unseen ? 'No se pudo ver en Flow la imagen nueva.' : 'Flow no hizo su imagen.');
                say(job, `⚠️ Clip ${n}: ${st.note}`);
              }
              saveJob(job);
            };
            if (preGeneratedImgBatches.has(bi)) {
              job.current = { kind: 'image', clip: batchNums[0], since: Date.now() };
              say(job, `🖼️ Lote ${bi + 1}/${clipBatches.length} (${rangeLabel}): imágenes iniciales ya pre-enviadas durante el upscaling anterior; esperando a que terminen…`);
              // nobody waited for the answer to that order, and what does not come with its sheet is asked for again
              if (batch.some((c) => sheetsOf(c).length)) await driver.waitForAgentIdle({ timeoutMs: 7 * 60 * 1000, shouldStop: stopNow });
              const waitRes = await driver.waitForMediaItemsReady(preGeneratedImgBatches.get(bi)!, {
                projectUrl: job.flowProjectUrl,
                timeoutMs: 7 * 60 * 1000,
                shouldStop: stopNow,
              });
              if (waitRes.blocked) {
                halted = true;
                job.phase = 'error';
                job.lastError = waitRes.blockedReason || 'Google Flow pidió verificación en Chrome.';
                say(job, `⚠️ ${job.lastError}`);
                return;
              }
              // (only what was sent ahead was asked for: with the whole batch, an order that Flow dropped whole was blamed on the sheets)
              const sent = preGeneratedImgBatches.get(bi)!;
              await startsAgain(batch.filter((c) => sent.includes(pictureName(c))), waitRes.missing);
              if (halted) return;
              await lostPictures(batch, { ...waitRes, filter: waitRes.filter || aheadFilter.get(bi) });
            } else {
              const existingImgs = await driver.findExistingMediaNames(expectedImgNames, { projectUrl: job.flowProjectUrl });
              const missingImgClips = batch.filter(
                (c) => !existingImgs.found.has(flowInitialImageName(Number(c.clipNumber), flowAspect, Boolean(c.isStaticBroll)))
              );
              // «Rehacer imagen y video»: the picture of before is still in Flow, and it is not the one the user wants
              const askedImgClips = batch.filter((c) => Boolean(stateOf(c).redoPictures) && !missingImgClips.includes(c));
              if (askedImgClips.length > 0) {
                if (stopNow()) return;
                job.current = { kind: 'image', clip: Number(askedImgClips[0].clipNumber), since: Date.now() };
                say(job, `🔁 Lote ${bi + 1}/${clipBatches.length}: borrando y rehaciendo ${askedImgClips.length} imagen(es) inicial(es) por «Rehacer» (Nano Banana 3 · 0 cr)…`);
                const names = askedImgClips.map(pictureName);
                // (`again`: what Flow has under those names is the picture of before, and must never pass for the new one)
                const askedRes = await driver.sendPromptAndWait(
                  buildFlowDeleteAndRedoPrompt(
                    askedImgClips.map((c, i) => ({
                      oldName: names[i],
                      kind: 'image' as const,
                      fixReason: askedAgain(stateOf(c)),
                      prompt: cleanFlowPrompt(c.imagePrompt),
                      modelLabel: 'Nano Banana 3',
                      sheets: sheetsOf(c),
                    })),
                    flowAspect
                  ),
                  { timeoutMs: 6 * 60 * 1000, shouldStop: stopNow, again: names, projectUrl: job.flowProjectUrl }
                );
                if (askedRes.blocked) {
                  halted = true;
                  job.phase = 'error';
                  job.lastError = askedRes.blockedReason || 'Google Flow pidió verificación en Chrome.';
                  say(job, `⚠️ ${job.lastError}`);
                  return;
                }
                const askedWait = await driver.waitForMediaItemsReady(names, { projectUrl: job.flowProjectUrl, timeoutMs: 6 * 60 * 1000, shouldStop: stopNow });
                // as with a picture made again after a ❌: once more without the sheet of its character, and the user is told
                // of the one that Flow did not make
                await startsAgain(askedImgClips, askedWait?.missing);
                if (halted) return;
                await newPictures(askedImgClips, askedWait, await lostPictures(askedImgClips, askedWait, true));
                if (stopNow()) return;
                saveJob(job);
              }
              if (missingImgClips.length === 0) {
                if (askedImgClips.length < batch.length) {
                  say(job, `♻️ Lote ${bi + 1}/${clipBatches.length} (${rangeLabel}): las ${batch.length} imagen(es) inicial(es) ya existen en Flow; pasando directo a revisión.`);
                }
              } else {
                for (const c of missingImgClips) {
                  const st = stateOf(c);
                  st.image = 'working';
                  st.imageAttempts += 1;
                }
                job.current = { kind: 'image', clip: Number(missingImgClips[0].clipNumber), since: Date.now() };
                say(job, `🖼️ Lote ${bi + 1}/${clipBatches.length} (${rangeLabel}): enviando ${missingImgClips.length} imagen(es) inicial(es) a Flow (Nano Banana 3 · 0 cr)…`);
                const imgBatchRes = await driver.sendPromptAndWait(
                  buildFlowInitialImagesBatchPrompt(
                    missingImgClips.map((c) => ({
                      clipNumber: Number(c.clipNumber),
                      imagePrompt: cleanFlowPrompt(c.imagePrompt),
                      isStaticBroll: Boolean(c.isStaticBroll),
                      sheets: sheetsOf(c),
                    })),
                    flowAspect
                  ),
                  { timeoutMs: 7 * 60 * 1000, shouldStop: stopNow }
                );
                if (imgBatchRes.blocked) {
                  halted = true;
                  job.phase = 'error';
                  job.lastError = imgBatchRes.blockedReason || 'Google Flow pidió verificación en Chrome.';
                  say(job, `⚠️ ${job.lastError}`);
                  return;
                }
                if (!imgBatchRes.ok) {
                  for (const c of missingImgClips) {
                    const st = stateOf(c);
                    st.image = 'error';
                    st.note = imgBatchRes.error || 'Flow no generó las imágenes del lote.';
                  }
                  say(job, `⚠️ Lote ${bi + 1} (${rangeLabel}) imágenes: ${imgBatchRes.error}`);
                  saveJob(job);
                  continue;
                }
                if (imgBatchRes.projectUrl) job.flowProjectUrl = imgBatchRes.projectUrl;
                if (imgBatchRes.chatUrl) job.flowChatUrl = imgBatchRes.chatUrl;
                const madeImgs = await driver.waitForMediaItemsReady(expectedImgNames, {
                  projectUrl: job.flowProjectUrl,
                  timeoutMs: 6 * 60 * 1000,
                  shouldStop: stopNow,
                });
                await startsAgain(missingImgClips, madeImgs?.missing);
                if (halted) return;
                await newPictures(missingImgClips, madeImgs, await lostPictures(missingImgClips, madeImgs));
              }
            }

            // STEP B: Fetch each image temporarily and review in Gemini (imageCheck); delete & redo ❌ until all ✅
            // Skip clips whose initial image was already reviewed & approved earlier (e.g. on resume after a stop).
            let needImgAudit = batch.filter((c) => {
              const st = stateOf(c);
              return !held.has(Number(c.clipNumber)) && !(st.imageCheck && st.imageCheck.verdict !== 'bad');
            });
            const latestDataUrls = new Map<number, string>();
            for (let round = 0; round < MAX_IMAGE_CHECKS && needImgAudit.length > 0; round++) {
              if (stopNow()) return;
              const redoList: Array<{ clip: any; reason: string }> = [];
              // Fetch Flow images & sheets sequentially (single Flow tab), then run Gemini web audits in parallel (2–3 tabs).
              const preparedAudits: Array<{
                c: any;
                n: number;
                st: ClipJobState;
                imgName: string;
                tmpPath: string;
                seenWith: Array<{ who: string; file: string }>;
              }> = [];
              for (const c of needImgAudit) {
                if (stopNow()) return;
                const n = Number(c.clipNumber);
                const st = stateOf(c);
                const imgName = flowInitialImageName(n, flowAspect, Boolean(c.isStaticBroll));
                const dataUrl = await driver.fetchMediaImageDataUrl(imgName, job.flowProjectUrl);
                if (!dataUrl) {
                  st.image = 'done';
                  continue;
                }
                latestDataUrls.set(n, dataUrl);
                const tmpPath = await writeTempImageFromDataUrl(dataUrl, `init_${n}_r${round}`);
                if (tmpPath) {
                  const prevTmp = tempImgFiles.get(n);
                  if (prevTmp && prevTmp !== tmpPath) fs.rmSync(prevTmp, { force: true });
                  tempImgFiles.set(n, tmpPath);
                }
                if (!imageCheckOn || imageChecksOff() || !tmpPath) {
                  st.image = 'done';
                  continue;
                }
                const seenWith = await sheetsToReview(sheetsOf(c));
                preparedAudits.push({ c, n, st, imgName, tmpPath, seenWith });
              }
              const auditOutcomes = await Promise.all(
                preparedAudits.map(async ({ c, n, st, imgName, tmpPath, seenWith }) => {
                  if (stopNow()) return null;
                  st.imageChecks = (st.imageChecks || 0) + 1;
                  job.current = { kind: 'review', clip: n, since: Date.now() };
                  say(job, `🔎 Clip ${n}: Gemini revisa imagen inicial de Flow (${st.imageChecks}/${MAX_IMAGE_CHECKS})…`);
                  const t0 = Date.now();
                  const revPrompt = imageReviewPrompt({
                    what: `el primer fotograma de un clip de ${clipSeconds(c, fallbackSec)} segundos de un documental histórico`,
                    imagePrompt: c.imagePrompt || '',
                    videoPrompt: c.isStaticBroll ? '' : c.videoPrompt || '',
                    refNames: seenWith.map((x) => x.who),
                    people: true,
                  });
                  const rev = await orderWithPatience('REVIEW', revPrompt, [tmpPath, ...seenWith.map((x) => x.file)], IMAGE_REVIEW_TIMEOUT_MS);
                  const ms = Date.now() - t0;
                  if (stopNow()) return null;
                  if (rev.ok && rev.text) {
                    const hash = fileHash(tmpPath);
                    const check: ImageCheck = { ...parseImageReview(rev.text), file: imgName, hash, at: Date.now(), ms };
                    st.imageCheck = check;
                    stats.checked += 1;
                    stats.ms += ms;
                    const icon = check.verdict === 'ok' ? '✅' : check.verdict === 'warn' ? '⚠️' : '❌';
                    say(job, `${icon} Clip ${n} · imagen Flow: ${check.summary.slice(0, 200)} (${Math.round(ms / 1000)} s)`);
                    if (check.verdict === 'bad') {
                      stats.rejected += 1;
                      if (round < MAX_IMAGE_CHECKS - 1) {
                        saveJob(job);
                        return { clip: c, reason: redoReasonFrom(check) };
                      }
                      check.gaveUp = true;
                      stats.gaveUp += 1;
                      st.image = 'done';
                      say(job, `⚠️ Clip ${n}: sigue mal tras ${MAX_IMAGE_CHECKS} imágenes; se continúa marcado para revisión.`);
                    } else {
                      st.image = 'done';
                    }
                  } else {
                    if (giveUpOnLimit(rev)) return null;
                    st.image = 'done';
                  }
                  saveJob(job);
                  return null;
                })
              );
              if (stopNow()) return;
              for (const item of auditOutcomes) if (item) redoList.push(item);
              if (redoList.length === 0) break;
              stats.remade += redoList.length;
              say(job, `🔁 Lote ${bi + 1}: pidiendo a Flow borrar y rehacer ${redoList.length} imagen(es) inicial(es) con ❌ (Nano Banana 3 · 0 cr)…`);
              const redoPrompt = buildFlowDeleteAndRedoPrompt(
                redoList.map((x) => {
                  const n = Number(x.clip.clipNumber);
                  return {
                    oldName: flowInitialImageName(n, flowAspect, Boolean(x.clip.isStaticBroll)),
                    kind: 'image' as const,
                    fixReason: x.reason,
                    prompt: cleanFlowPrompt(x.clip.imagePrompt),
                    modelLabel: 'Nano Banana 3',
                    sheets: sheetsOf(x.clip),
                  };
                }),
                flowAspect
              );
              needImgAudit = redoList.map((x) => x.clip);
              const again = needImgAudit.map(pictureName);
              const redoRes = await driver.sendPromptAndWait(redoPrompt, { timeoutMs: 6 * 60 * 1000, shouldStop: stopNow, again, projectUrl: job.flowProjectUrl });
              if (redoRes.blocked) {
                halted = true;
                job.phase = 'error';
                job.lastError = redoRes.blockedReason || 'Google Flow pidió verificación en Chrome.';
                say(job, `⚠️ ${job.lastError}`);
                return;
              }
              const redone = await driver.waitForMediaItemsReady(again, { projectUrl: job.flowProjectUrl, timeoutMs: 6 * 60 * 1000, shouldStop: stopNow });
              await startsAgain(needImgAudit, redone?.missing);
              if (halted) return;
              // the one that is there is the one that was turned down: it is not looked at again as if it were another
              const lost = await lostPictures(needImgAudit, redone, true);
              for (const n of lost) {
                const check = job.clips[String(n)]?.imageCheck;
                if (check) check.gaveUp = true;
                stats.gaveUp += 1;
              }
              needImgAudit = needImgAudit.filter((c) => !lost.has(Number(c.clipNumber)));
            }

            // Kick off non-waiting pre-animate check once initial images are ready (nobody waits, free or paid).
            if (imageCheckOn && !imageChecksOff()) {
              for (const c of batch) {
                const cn = Number(c.clipNumber);
                const cst = stateOf(c);
                if (c.isStaticBroll || held.has(cn) || (cst.videoAttempts || 0) >= MAX_VIDEO_ATTEMPTS) continue;
                const tmp = tempImgFiles.get(cn);
                if (!tmp) continue;
                launchPreAnimateCheck(c, cst, {
                  imagePathOverride: tmp,
                  imageFileNameOverride: flowInitialImageName(cn, flowAspect, false),
                  isClosed: () => batchClosed,
                });
              }
            }

            // Save static B-Roll images of this batch directly into 05_Clips_Video (they don't generate videos)
            for (const c of batch) {
              if (!c.isStaticBroll) continue;
              const n = Number(c.clipNumber);
              const st = stateOf(c);
              const brollData = latestDataUrls.get(n) || (await driver.fetchMediaImageDataUrl(flowInitialImageName(n, flowAspect, true), job.flowProjectUrl));
              if (brollData) {
                try {
                  const saved = await saveChecked('05_Clips_Video', `${pad(n)}_Broll_Flow_${slugFor(c)}`, brollData, 'image');
                  st.image = 'done';
                  st.video = 'done';
                  st.videoFile = saved.fileName;
                  st.note = noteWithSheet(st, pictureNotes.get(n));
                  deps.linkClipVideo?.(job.docId, root, n, saved.fileName);
                  say(job, `✅ Clip ${n} (B-Roll estático): guardado en 05_Clips_Video (${saved.fileName}).`);
                } catch (e: any) {
                  st.video = 'error';
                  st.note = String(e?.message || e).slice(0, 200);
                }
              } else if (pictureNotes.has(n)) {
                st.image = 'error';
              }
              saveJob(job);
            }

            // People-clip rule (12/27/2026): attempts 1 & 2 free in Google Vids; attempt 3 ONLY in Flow Omni 1.2 Flash
            // (<= 24 cr); attempt 4+ or failed paid Flow -> back to Vids. Busy/failing Vids NEVER jumps to Flow paid.
            const routeOf = (c: any) => {
              const st = stateOf(c);
              return decideClipVideoRoute({
                clip: c,
                docFlowVideoEngine: doc.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER',
                references: doc.references,
                peopleFailedAttempts: st.peopleFailedAttempts,
                flowPaidFailed: st.flowPaidFailed,
                hasUnresolvedPaidReservation: Boolean(st.paidAttemptReservation),
              });
            };
            const reservePaidOmniBeforeSend = (clipsList: any[]) => {
              const now = Date.now();
              for (const c of clipsList) {
                const cn = Number(c.clipNumber);
                const st = stateOf(c);
                st.paidAttemptReservation = {
                  clipKey: st.clipKey || clipIdentityKey(c),
                  clipNumber: cn,
                  mediaName: flowVideoClipName(cn, flowAspect),
                  projectUrl: job.flowProjectUrl || '',
                  attempt: routeOf(c).attemptNumber,
                  at: now,
                };
                syncClipHistory(job, c, st);
              }
              saveJob(job);
            };
            const settlePaidOmni = (c: any, st: ClipJobState, event: PaidReservationEvent) => {
              if (!st.paidAttemptReservation && (event.kind === 'saved_to_disk' || event.kind === 'proven_unsent')) return;
              applyPaidReservationPolicy(st, event);
              syncClipHistory(job, c, st);
            };
            const handlePaidOmniSendError = (
              clipsList: any[],
              prevStates: Map<number, { engine: ClipJobState['lastVideoEngine']; attempts: number }>,
              res: { ok: boolean; blocked?: boolean; sent?: boolean },
              opts: { resetVideoPending?: boolean; deleteRemadeOnBlocked?: boolean }
            ) => {
              if (res.ok) return;
              // Skeptic R3 #2: ONLY explicit `sent === false` proves the order never left; missing `sent` is treated as PAID.
              const provenUnsent = res.sent === false;
              for (const c of clipsList) {
                const cn = Number(c.clipNumber);
                const prev = prevStates.get(cn)!;
                const st = stateOf(c);
                if (provenUnsent) {
                  settlePaidOmni(c, st, { kind: 'proven_unsent' });
                  st.lastVideoEngine = prev.engine;
                  if (opts.resetVideoPending || res.blocked) {
                    st.video = 'pending';
                    st.videoAttempts = prev.attempts;
                  }
                  if (opts.deleteRemadeOnBlocked && res.blocked) remade.delete(cn);
                } else {
                  settlePaidOmni(c, st, { kind: 'uncertain_or_failed' });
                }
              }
            };
            const sendPaidOmni = async <R extends { ok: boolean; blocked?: boolean; sent?: boolean; error?: string }>(
              clipsList: any[],
              prevStates: Map<number, { engine: ClipJobState['lastVideoEngine']; attempts: number }>,
              opts: { resetVideoPending?: boolean; deleteRemadeOnBlocked?: boolean },
              doSend: () => Promise<R>
            ): Promise<R> => {
              reservePaidOmniBeforeSend(clipsList);
              let res: R;
              try {
                res = await doSend();
              } catch (err) {
                for (const c of clipsList) {
                  settlePaidOmni(c, stateOf(c), { kind: 'uncertain_or_failed' });
                }
                saveJob(job);
                throw err;
              }
              handlePaidOmniSendError(clipsList, prevStates, res, opts);
              return res;
            };
            const recoveredPaidClips = new Map<number, { mediaName: string; projectUrl: string }>();
            const hasUnreviewedVideoOnDisk = (c: any): boolean => {
              const cst = stateOf(c);
              if (asksAgain(cst) || cst.replaceVideo || cst.review || recoveredPaidClips.has(Number(c.clipNumber)) || !cst.videoFile) return false;
              const fp = path.join(clipsDir, cst.videoFile);
              try {
                return fs.existsSync(fp) && fs.statSync(fp).size > 50_000;
              } catch {
                return false;
              }
            };
            const runVidsClipInFlowAuto = async (
              c: any,
              st: ClipJobState
            ): Promise<'ok' | 'busy' | 'failed' | 'stop'> => {
              if (stopNow()) return 'stop';
              const n = Number(c.clipNumber);
              if (vidsMissingFreshImg.has(n)) {
                st.video = 'pending';
                st.waitingForVids = { reason: 'Falta la imagen inicial corregida', at: Date.now() };
                st.note = noteWithSheet(st, '⏳ No se pudo descargar la imagen inicial corregida para Google Vids: no se anima la imagen vieja ni se gasta intento.');
                say(job, `⚠️ Clip ${n}: ${st.note}`);
                saveJob(job);
                return 'failed';
              }
              if (vidsUnavailableReason) {
                st.video = 'pending';
                st.waitingForVids = { reason: vidsUnavailableReason, at: Date.now(), rateLimited: true };
                st.note = noteWithSheet(st, `⏳ Esperando Google Vids (${vidsUnavailableReason}): no salta a Flow pagado.`);
                say(job, `⏳ Clip ${n}: ${st.note}`);
                saveJob(job);
                return 'busy';
              }
              // Reserve the single Google Vids lane SYNCHRONOUSLY BEFORE fetching/preparing the image (prevents TOCTOU race).
              const lane = tryAcquireVidsLane(`flow-auto:${job.docId}:${n}`, { isAlive: () => activeDocId === job.docId });
              if (!lane.ok) {
                st.video = 'pending';
                st.waitingForVids = { reason: lane.busyReason, at: Date.now() };
                st.note = noteWithSheet(st, `⏳ Esperando Google Vids (${lane.busyReason}): no salta a Flow pagado.`);
                say(job, `⏳ Clip ${n}: ${st.note}`);
                saveJob(job);
                return 'busy';
              }
              try {
                let imgPath = tempImgFiles.get(n) || '';
                if (!imgPath || !fs.existsSync(imgPath)) {
                  const imgData = await driver.fetchMediaImageDataUrl(flowInitialImageName(n, flowAspect, false), job.flowProjectUrl);
                  if (imgData) {
                    imgPath = await writeTempImageFromDataUrl(imgData, `init_${n}_vids`);
                    if (imgPath) setBatchTempImage(n, imgPath);
                  }
                }
                if (!imgPath || !fs.existsSync(imgPath)) {
                  st.video = 'pending';
                  st.waitingForVids = { reason: 'Falta la imagen inicial para Google Vids', at: Date.now() };
                  st.note = noteWithSheet(st, '⏳ Falta la imagen inicial para enviar a Google Vids: no salta a Flow pagado.');
                  say(job, `⚠️ Clip ${n}: ${st.note}`);
                  saveJob(job);
                  return 'failed';
                }
                const readyImg = await vidsReadyImage(imgPath);
                const dur = Math.min(15, Math.max(3, Math.round(clipSeconds(c, fallbackSec))));
                const prevEngine = st.lastVideoEngine;
                st.video = 'working';
                st.lastVideoEngine = 'VIDS';
                syncClipHistory(job, c, st);
                job.current = { kind: 'video', clip: n, since: Date.now() };
                say(job, `🎬 Clip ${n} (con personas · intento ${routeOf(c).attemptNumber}): Google Vids gratis (0 cr)…`);
                let out: OrderOutcome = { ok: false, error: 'Parado.' };
                const vidsLimitNow = vidsConcurrencyNow();
                const vidsMulti = vidsLimitNow > 1;
                for (let restartTry = 0; restartTry <= 2; restartTry++) {
                  if (stopNow()) return 'stop';
                  out = await sendOrder('VIDS', job.docId, vidsPromptFor(c, dur), [readyImg], VIDS_TIMEOUT_MS, {
                    durationSec: dur,
                    freshDoc: vidsMulti,
                    maxConcurrent: vidsLimitNow,
                    vidsDocUrl: vidsMulti ? '' : job.vidsDocUrl || '',
                    vidsDocTitle: `Huellas · ${String(doc.title || job.docId).slice(0, 80)} · clips`,
                    ownerTag: `doc:${job.docId}`,
                  }, stopNow);
                  if (!vidsMulti && out.vidsDocUrl && out.vidsDocUrl !== job.vidsDocUrl) {
                    job.vidsDocUrl = out.vidsDocUrl;
                    saveJob(job);
                  }
                  if (out.ok || stopNow() || !out.restarted || restartTry === 2) break;
                  say(job, `🔁 Clip ${n}: la extensión se reinició a mitad del pedido de Vids; se reintenta (${restartTry + 1}/2).`);
                  await pause(15 * 1000);
                }
                if (!out.ok || !out.dataUrl) {
                  if (!stopNow()) deps.noteVidsIssue?.(String(out.error || 'fallo Vids en clip con personas'));
                }
                if (stopNow()) return 'stop';
                if (!out.ok || !out.dataUrl) {
                  const limited = isLimit(out);
                  const errMsg = String(out.error || 'ocupado o sin respuesta').slice(0, 140);
                  if (limited) vidsUnavailableReason = errMsg;
                  st.video = 'pending';
                  st.lastVideoEngine = prevEngine;
                  st.waitingForVids = { reason: errMsg, at: Date.now(), ...(limited ? { rateLimited: true } : {}) };
                  syncClipHistory(job, c, st);
                  st.note = noteWithSheet(
                    st,
                    `⏳ Google Vids no devolvió el clip (${errMsg.slice(0, 120)}): espera a Vids y nunca salta a Flow pagado.`
                  );
                  say(job, `⚠️ Clip ${n}: ${st.note}`);
                  saveJob(job);
                  return 'failed';
                }
                const fileNameBase = `${pad(n)}_Clip_Vids_1080p_${slugFor(c)}`;
                // When replacing an existing clip with review enabled, stage the candidate outside 05_Clips_Video
                // and do NOT overwrite or linkClipVideo until Gemini approves the candidate!
                if (opts.review && st.replaceVideo) {
                  const parsed = parseBase64DataUrl(out.dataUrl);
                  const clean =
                    parsed
                      ? parsed.mime && parsed.header === parsed.mime
                        ? out.dataUrl
                        : `data:${parsed.mime || 'video/mp4'};base64,${parsed.base64}`
                      : '';
                  const bad = checkMedia(clean, 'video');
                  if (bad || !parsed) {
                    st.video = 'pending';
                    st.waitingForVids = { reason: bad || 'Archivo de video no válido', at: Date.now() };
                    st.note = noteWithSheet(st, `⏳ Google Vids devolvió un archivo no válido (${bad || 'vacío'}): no salta a Flow pagado.`);
                    say(job, `⚠️ Clip ${n}: ${st.note}`);
                    saveJob(job);
                    return 'failed';
                  }
                  const stageDir = path.join(dir, 'vids-candidates', safeDocKey);
                  fs.mkdirSync(stageDir, { recursive: true });
                  const tmpPath = path.join(stageDir, `${pad(n)}_candidate_${Date.now()}.mp4`);
                  const prevCand = stagedVidsCandidates.get(n);
                  if (prevCand) {
                    try {
                      fs.rmSync(prevCand.tmpPath, { force: true });
                    } catch {}
                  }
                  fs.writeFileSync(tmpPath, Buffer.from(parsed.base64, 'base64'));
                  stagedVidsCandidates.set(n, { tmpPath, fileNameBase, dataUrl: clean });
                  st.video = 'working';
                  st.lastVideoEngine = 'VIDS';
                  st.videoAttempts = (st.videoAttempts || 0) + 1;
                  st.waitingForVids = undefined;
                  st.updatedAt = Date.now();
                  syncClipHistory(job, c, st);
                  say(job, `🧪 Clip ${n}: candidato de Google Vids listo en prueba (el video actual no se toca hasta aprobar revisión).`);
                  saveJob(job);
                  return 'ok';
                }
                let saved: { fileName: string };
                try {
                  saved = await saveChecked('05_Clips_Video', fileNameBase, out.dataUrl, 'video');
                } catch (e: any) {
                  st.video = 'pending';
                  st.waitingForVids = { reason: String(e?.message || e).slice(0, 120), at: Date.now() };
                  st.note = noteWithSheet(
                    st,
                    `⏳ Google Vids devolvió un archivo no válido (${String(e?.message || e).slice(0, 120)}): no salta a Flow pagado.`
                  );
                  say(job, `⚠️ Clip ${n}: ${st.note}`);
                  saveJob(job);
                  return 'failed';
                }
                st.video = 'done';
                st.videoFile = saved.fileName;
                st.lastVideoEngine = 'VIDS';
                st.videoAttempts = (st.videoAttempts || 0) + 1;
                st.waitingForVids = undefined;
                st.replaceVideo = undefined;
                st.review = undefined;
                st.redoAsked = st.redoPictures = st.redoReason = st.redoSent = undefined;
                st.note = noteWithSheet(st, pictureNotes.get(n));
                st.updatedAt = Date.now();
                syncClipHistory(job, c, st);
                try {
                  deps.linkClipVideo?.(job.docId, root, n, saved.fileName);
                } catch (e) {
                  say(job, `⚠️ Clip ${n}: guardado desde Vids, pero no se pudo enlazar automáticamente (${String((e as any)?.message || e).slice(0, 120)}).`);
                }
                say(job, `✅ Clip ${n}: guardado gratis desde Google Vids (${saved.fileName}).`);
                saveJob(job);
                return 'ok';
              } finally {
                lane.release();
              }
            };
            const vidsSavedThisRound = new Set<number>();
            const vidsPendingSkip = new Set<number>();
            const vidsBusyOnlySkip: any[] = [];
            let vidsBusyRetried = false;
            const retryBusyVidsOnce = async (targetList: any[]) => {
              if (vidsBusyRetried || vidsBusyOnlySkip.length === 0 || vidsUnavailableReason || stopNow()) return;
              vidsBusyRetried = true;
              const queued = vidsBusyOnlySkip.splice(0);
              for (const c of queued) {
                if (stopNow() || vidsUnavailableReason) break;
                const vr = await runVidsClipInFlowAuto(c, stateOf(c));
                if (vr === 'stop') return;
                if (vr === 'ok') {
                  const cn = Number(c.clipNumber);
                  vidsPendingSkip.delete(cn);
                  vidsSavedThisRound.add(cn);
                  targetList.push(c);
                }
              }
            };

            // STEP C: Generate videos for THIS batch split strictly by model:
            //   - Non-people -> Veo 3.1 - Lite [Lower Priority] (0 cr)
            //   - People attempts 1–2 (or 4+, or already failed in Flow) -> Google Vids (0 cr)
            //   - People attempt 3 (never failed in Flow paid) -> Omni 1.2 Flash (<= 24 cr)
            const videoBatch = batch.filter((c) => !c.isStaticBroll && !held.has(Number(c.clipNumber)));
            const expectedVideoNames = videoBatch.map((c) => flowVideoClipName(Number(c.clipNumber), flowAspect));
            // (and, seen on the way, the pictures of the next batch, which is sent ahead below)
            const videosThere = () => driver.findExistingMediaNames(expectedVideoNames, { projectUrl: job.flowProjectUrl, also: (clipBatches[bi + 1] || []).map(pictureName) });
            let existingVideos = await videosThere();
            // A run that stopped with the order of a clip out, and Flow is still making something: it may be that clip. It
            // is waited for before it is taken for one that Flow does not have, which would be asked for, and paid, twice
            const onTheirWay = videoBatch
              .filter((c) => stateOf(c).redoSent || stateOf(c).paidAttemptReservation)
              .map((c) => flowVideoClipName(Number(c.clipNumber), flowAspect))
              .filter((name) => !existingVideos.found.has(name));
            if (onTheirWay.length && existingVideos.activePercentCount > 0) {
              say(job, `⏳ Lote ${bi + 1}/${clipBatches.length}: Flow todavía está generando; se espera a que termine antes de pedir ningún clip otra vez…`);
              const still = await driver.waitForMediaItemsReady(onTheirWay, { projectUrl: job.flowProjectUrl, timeoutMs: 12 * 60 * 1000, shouldStop: stopNow });
              if (still.blocked) {
                halted = true;
                job.phase = 'error';
                job.lastError = still.blockedReason || 'Google Flow pidió verificación en Chrome.';
                say(job, `⚠️ ${job.lastError}`);
                return;
              }
              if (stopNow()) return;
              existingVideos = await videosThere();
            }
            // Resolve any write-ahead paid Flow Omni reservations left open by a prior crash/restart
            // using the clipNumber, mediaName, and projectUrl SAVED inside the reservation (never today's clipNumber).
            // - Found in Flow -> download without paying again;
            // - Missing in Flow -> NEVER repay automatically; KEEP reservation, mark flowPaidFailed and fall back to FREE Vids!
            for (const c of videoBatch) {
              const st = stateOf(c);
              const resv = st.paidAttemptReservation;
              if (!resv) continue;
              // Do not get stuck recovering an old Flow copy when the user asked for a new image (`redoPictures`)
              // or when a prior download already proved the Flow copy is the same old take (`skipRecovery`).
              // The reservation itself STAYS on disk (never cleared on doubt), so routing stays in FREE Vids.
              if (resv.skipRecovery || st.redoPictures) continue;
              const cn = Number(c.clipNumber);
              const resvName = resv.mediaName || flowVideoClipName(resv.clipNumber || cn, flowAspect);
              const resvProj = resv.projectUrl || job.flowProjectUrl || '';
              let foundPaid = false;
              if (resvProj === (job.flowProjectUrl || '') && resvName === flowVideoClipName(cn, flowAspect)) {
                foundPaid = existingVideos.found.has(resvName);
              } else {
                let rCheck = await driver.findExistingMediaNames([resvName], { projectUrl: resvProj });
                if (!rCheck.found.has(resvName) && rCheck.activePercentCount > 0) {
                  say(job, `⏳ Clip ${cn}: el proyecto anterior (${resvName}) todavía está generando; esperando antes de decidir…`);
                  const rWait = await driver.waitForMediaItemsReady([resvName], {
                    projectUrl: resvProj,
                    timeoutMs: 12 * 60 * 1000,
                    shouldStop: stopNow,
                  });
                  if (rWait.blocked) {
                    halted = true;
                    job.phase = 'error';
                    job.lastError = rWait.blockedReason || 'Google Flow pidió verificación en Chrome.';
                    say(job, `⚠️ ${job.lastError}`);
                    return;
                  }
                  if (stopNow()) return;
                  rCheck = await driver.findExistingMediaNames([resvName], { projectUrl: resvProj });
                }
                foundPaid = rCheck.found.has(resvName);
              }
              if (foundPaid) {
                recoveredPaidClips.set(cn, { mediaName: resvName, projectUrl: resvProj });
                madeAgain(st);
                st.lastVideoEngine = 'FLOW_OMNI';
                syncClipHistory(job, c, st);
                say(job, `♻️ Clip ${cn}: se encontró en Flow el video de la reserva pagada anterior (${resvName}); se descarga sin volver a pagar.`);
                saveJob(job);
              } else {
                settlePaidOmni(c, st, { kind: 'uncertain_or_failed' });
                st.video = 'pending';
                say(job, `⚠️ Clip ${cn}: había una reserva de pago de Flow sin resolver (${resvName}) y el video no apareció; la reserva se conserva, nunca se vuelve a pagar solo, pasa gratis a Google Vids.`);
                saveJob(job);
              }
            }
            /** clips whose video was asked for again in this run: what Flow had under their name is not what is wanted */
            const remade = new Set<number>();
            /** the names a wait did not see, with what to tell the user */
            const whyNot = new Map<string, string>();
            const staleBadVideos = videoBatch.filter((c) => {
              const cn = Number(c.clipNumber);
              if (recoveredPaidClips.has(cn)) return false;
              const vn = flowVideoClipName(cn, flowAspect);
              // «Rehacer» by hand: the clip of before is still in Flow, and downloading it again would change nothing
              return !hasUnreviewedVideoOnDisk(c) && asksAgain(stateOf(c)) && existingVideos.found.has(vn);
            });
            const staleBadSet = new Set(staleBadVideos.map((c) => Number(c.clipNumber)));
            const missingVideos = videoBatch.filter(
              (c) =>
                !recoveredPaidClips.has(Number(c.clipNumber)) &&
                !hasUnreviewedVideoOnDisk(c) &&
                !staleBadSet.has(Number(c.clipNumber)) &&
                !existingVideos.found.has(flowVideoClipName(Number(c.clipNumber), flowAspect))
            );
            const unreviewedDiskCount = videoBatch.filter((c) => hasUnreviewedVideoOnDisk(c)).length;
            const reusedCount = videoBatch.length - missingVideos.length - staleBadVideos.length - unreviewedDiskCount;
            if (reusedCount > 0) {
              say(job, `♻️ Lote ${bi + 1}/${clipBatches.length}: ${reusedCount}/${videoBatch.length} video(s) ya existen en Flow (0 cr extra).`);
            }

            const staleVids = staleBadVideos.filter((c) => routeOf(c).route === 'VIDS');
            const staleFlow = staleBadVideos.filter((c) => routeOf(c).route !== 'VIDS');

            if (staleBadVideos.length > 0) {
              if (stopNow()) return;
              const staleImgCause = staleBadVideos.filter(
                (c) => stateOf(c).review?.cause === 'imagen' && (stateOf(c).imageChecks || 0) < MAX_IMAGE_CHECKS
              );
              if (staleImgCause.length > 0) {
                say(
                  job,
                  `🔁 Lote ${bi + 1}/${clipBatches.length}: borrando y rehaciendo ${staleImgCause.length} imagen(es) inicial(es) de clips con ❌ previos…`
                );
                const rStaleImg = await driver.sendPromptAndWait(
                  buildFlowDeleteAndRedoPrompt(
                    staleImgCause.map((c) => ({
                      oldName: flowInitialImageName(Number(c.clipNumber), flowAspect, false),
                      kind: 'image' as const,
                      fixReason: redoReasonFrom(stateOf(c).review, 'Corregir fallo detectado en revisión previa.'),
                      prompt: cleanFlowPrompt(c.imagePrompt),
                      modelLabel: 'Nano Banana 3',
                      sheets: sheetsOf(c),
                    })),
                    flowAspect
                  ),
                  { timeoutMs: 6 * 60 * 1000, shouldStop: stopNow, again: staleImgCause.map(pictureName), projectUrl: job.flowProjectUrl }
                );
                if (rStaleImg.blocked) {
                  halted = true;
                  job.phase = 'error';
                  job.lastError = rStaleImg.blockedReason || 'Google Flow pidió verificación en Chrome.';
                  say(job, `⚠️ ${job.lastError}`);
                  return;
                }
                const redone = await driver.waitForMediaItemsReady(
                  staleImgCause.map((c) => flowInitialImageName(Number(c.clipNumber), flowAspect, false)),
                  { projectUrl: job.flowProjectUrl, timeoutMs: 6 * 60 * 1000, shouldStop: stopNow }
                );
                await startsAgain(staleImgCause, redone?.missing);
                if (halted) return;
                const lostStale = await lostPictures(staleImgCause, redone, true);
                for (const c of staleImgCause) {
                  if (routeOf(c).route !== 'VIDS') continue;
                  const cn = Number(c.clipNumber);
                  // Drop the OLD temp image first so a failed download NEVER animates the stale picture!
                  clearBatchTempImage(cn);
                  const freshData = lostStale.has(cn)
                    ? ''
                    : await driver.fetchMediaImageDataUrl(flowInitialImageName(cn, flowAspect, false), job.flowProjectUrl);
                  const freshTmp = freshData ? await writeTempImageFromDataUrl(freshData, `init_${cn}_stale_redo`) : '';
                  if (freshTmp) {
                    setBatchTempImage(cn, freshTmp);
                  } else {
                    vidsMissingFreshImg.add(cn);
                    const cst = stateOf(c);
                    cst.video = 'pending';
                    cst.waitingForVids = { reason: 'No se pudo descargar la imagen inicial corregida', at: Date.now() };
                    cst.note = noteWithSheet(cst, '⏳ No se pudo descargar la imagen inicial corregida para Google Vids: no se anima la imagen vieja ni se gasta intento.');
                    say(job, `⚠️ Clip ${cn}: ${cst.note}`);
                    saveJob(job);
                  }
                }
              }

              const staleLower = staleFlow.filter((c) => routeOf(c).route === 'FLOW_LOWER');
              const staleOmni = staleFlow.filter((c) => routeOf(c).route === 'FLOW_OMNI');
              for (const sGroup of [
                {
                  list: staleLower,
                  engineTag: 'FLOW_LOWER' as const,
                  modelLabel: 'Veo 3.1 - Lite [Lower Priority]',
                  maxCreditsPerItem: 0,
                },
                {
                  list: staleOmni,
                  engineTag: 'FLOW_OMNI' as const,
                  modelLabel: 'Omni 1.2 Flash',
                  maxCreditsPerItem: FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO,
                },
              ]) {
                if (sGroup.list.length === 0) continue;
                const prevStates = new Map<number, { engine: ClipJobState['lastVideoEngine']; video: ClipJobState['video']; attempts: number }>();
                for (const c of sGroup.list) {
                  const cn = Number(c.clipNumber);
                  const st = stateOf(c);
                  prevStates.set(cn, { engine: st.lastVideoEngine, video: st.video, attempts: st.videoAttempts });
                  st.video = 'working';
                  st.videoAttempts += 1;
                  st.lastVideoEngine = sGroup.engineTag;
                  remade.add(cn);
                }
                job.current = { kind: 'video', clip: Number(sGroup.list[0].clipNumber), since: Date.now() };
                say(
                  job,
                  `🔁 Lote ${bi + 1}/${clipBatches.length}: borrando ${sGroup.list.length} clip(s) ${
                    sGroup.list.some((c) => stateOf(c).redoAsked) ? 'que pediste rehacer' : 'marcados previamente con ❌'
                  } en Flow (${sGroup.modelLabel}) y regenerando antes de descargar…`
                );
                const stalePrompt = buildFlowDeleteAndRedoPrompt(
                  sGroup.list.map((c) => {
                    const n = Number(c.clipNumber);
                    return {
                      oldName: flowVideoClipName(n, flowAspect),
                      kind: 'video' as const,
                      fixReason: stateOf(c).redoAsked
                        ? askedAgain(stateOf(c))
                        : redoReasonFrom(stateOf(c).review, 'Corregir fallo detectado en revisión previa.'),
                      prompt: cleanFlowPrompt(c.videoPrompt || c.imagePrompt),
                      modelLabel: sGroup.modelLabel,
                      startingFrame: flowInitialImageName(n, flowAspect, false),
                      durationSec: clipSeconds(c, fallbackSec),
                    };
                  }),
                  flowAspect
                );
                const runStaleSend = () =>
                  sendAgain(sGroup.list, () =>
                    driver.sendPromptAndWait(stalePrompt, {
                      timeoutMs: 12 * 60 * 1000,
                      shouldStop: stopNow,
                      again: sGroup.list.map((c) => flowVideoClipName(Number(c.clipNumber), flowAspect)),
                      projectUrl: job.flowProjectUrl,
                      maxCreditsPerItem: sGroup.maxCreditsPerItem,
                      maxTotalCredits: sGroup.list.length * sGroup.maxCreditsPerItem,
                    })
                  );
                const staleRes =
                  sGroup.engineTag === 'FLOW_OMNI'
                    ? await sendPaidOmni(sGroup.list, prevStates, { resetVideoPending: true, deleteRemadeOnBlocked: true }, runStaleSend)
                    : await runStaleSend();
                if (sGroup.engineTag !== 'FLOW_OMNI' && (staleRes.blocked || (!staleRes.ok && !staleRes.sent))) {
                  for (const c of sGroup.list) {
                    const cn = Number(c.clipNumber);
                    const prev = prevStates.get(cn)!;
                    const st = stateOf(c);
                    st.lastVideoEngine = prev.engine;
                    st.video = 'pending';
                    st.videoAttempts = prev.attempts;
                    remade.delete(cn);
                  }
                }
                if (staleRes.blocked) {
                  halted = true;
                  job.phase = 'error';
                  job.lastError = staleRes.blockedReason || 'Google Flow pidió verificación en Chrome.';
                  say(job, `⚠️ ${job.lastError}`);
                  saveJob(job);
                  return;
                }
                if (!staleRes.ok) say(job, `⚠️ Lote ${bi + 1} (redo previos ${sGroup.modelLabel}): ${staleRes.error}`);
                saveJob(job);
              }
            }

            const vidsClips = missingVideos.filter((c) => routeOf(c).route === 'VIDS');
            const lowerClips = missingVideos.filter((c) => routeOf(c).route === 'FLOW_LOWER');
            const omniClips = missingVideos.filter((c) => routeOf(c).route === 'FLOW_OMNI');

            for (const c of [...staleVids, ...vidsClips]) {
              if (stopNow()) return;
              const vr = await runVidsClipInFlowAuto(c, stateOf(c));
              if (vr === 'stop') return;
              if (vr === 'ok') vidsSavedThisRound.add(Number(c.clipNumber));
              else {
                vidsPendingSkip.add(Number(c.clipNumber));
                if (vr === 'busy' && !vidsUnavailableReason && !vidsMissingFreshImg.has(Number(c.clipNumber))) {
                  vidsBusyOnlySkip.push(c);
                }
              }
            }

            for (const group of [
              { model: 'VEO_3_1_LITE_LOWER_PRIORITY' as const, label: 'Veo 3.1 - Lite [Lower Priority] (0 cr)', list: lowerClips, engineTag: 'FLOW_LOWER' as const, maxCreditsPerItem: 0 },
              { model: 'OMNI_1_1_FLASH' as const, label: 'Omni 1.2 Flash (intento 3 · máx 24 cr)', list: omniClips, engineTag: 'FLOW_OMNI' as const, maxCreditsPerItem: FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO },
            ]) {
              if (group.list.length === 0) continue;
              if (stopNow()) return;
              const prevStates = new Map<number, { engine: ClipJobState['lastVideoEngine']; attempts: number }>();
              for (const c of group.list) {
                const st = stateOf(c);
                prevStates.set(Number(c.clipNumber), { engine: st.lastVideoEngine, attempts: st.videoAttempts });
                st.video = 'working';
                st.videoAttempts += 1;
                st.lastVideoEngine = group.engineTag;
              }
              job.current = { kind: 'video', clip: Number(group.list[0].clipNumber), since: Date.now() };
              say(job, `🎬 Lote ${bi + 1}/${clipBatches.length}: generando ${group.list.length} video(s) con ${group.label}…`);
              const runVidSend = () =>
                sendAgain(group.list.filter((c) => asksAgain(stateOf(c))), () =>
                  driver.sendPromptAndWait(
                    buildFlowVideosBatchPrompt(
                      group.list.map((c) => ({
                        clipNumber: Number(c.clipNumber),
                        videoPrompt: cleanFlowPrompt(c.videoPrompt || c.imagePrompt),
                        durationSec: clipSeconds(c, fallbackSec),
                      })),
                      group.model,
                      flowAspect
                    ),
                    {
                      timeoutMs: 12 * 60 * 1000,
                      shouldStop: stopNow,
                      maxCreditsPerItem: group.maxCreditsPerItem,
                      maxTotalCredits: group.list.length * group.maxCreditsPerItem,
                    }
                  )
                );
              const vidRes =
                group.engineTag === 'FLOW_OMNI'
                  ? await sendPaidOmni(group.list, prevStates, { resetVideoPending: true }, runVidSend)
                  : await runVidSend();
              if (group.engineTag !== 'FLOW_OMNI' && (vidRes.blocked || (!vidRes.ok && !vidRes.sent))) {
                for (const c of group.list) {
                  const prev = prevStates.get(Number(c.clipNumber))!;
                  const st = stateOf(c);
                  st.lastVideoEngine = prev.engine;
                  st.video = 'pending';
                  st.videoAttempts = prev.attempts;
                }
              }
              if (vidRes.blocked) {
                halted = true;
                job.phase = 'error';
                job.lastError = vidRes.blockedReason || 'Google Flow pidió verificación en Chrome.';
                say(job, `⚠️ ${job.lastError}`);
                saveJob(job);
                return;
              }
              if (!vidRes.ok) {
                say(job, `⚠️ Lote ${bi + 1} (${group.label}): ${vidRes.error}`);
              }
              saveJob(job);
            }

            const expectedFlowVideoNames = videoBatch
              .filter((c) => {
                const cn = Number(c.clipNumber);
                return !recoveredPaidClips.has(cn) && !vidsSavedThisRound.has(cn) && !vidsPendingSkip.has(cn) && !hasUnreviewedVideoOnDisk(c);
              })
              .map((c) => flowVideoClipName(Number(c.clipNumber), flowAspect));
            if (expectedFlowVideoNames.length > 0 && (lowerClips.length > 0 || omniClips.length > 0 || staleFlow.length > 0 || existingVideos.activePercentCount > 0)) {
              say(job, `⏳ Lote ${bi + 1}/${clipBatches.length}: esperando a que terminen de renderizar los ${expectedFlowVideoNames.length} video(s) en Flow antes de bajar en 1080p…`);
              const readyVid = await driver.waitForMediaItemsReady(expectedFlowVideoNames, {
                projectUrl: job.flowProjectUrl,
                timeoutMs: 12 * 60 * 1000,
                shouldStop: stopNow,
              });
              if (readyVid.blocked) {
                halted = true;
                job.phase = 'error';
                job.lastError = readyVid.blockedReason || 'Google Flow pidió verificación en Chrome.';
                say(job, `⚠️ ${job.lastError}`);
                return;
              }
              if (readyVid.missing.length > 0) {
                for (const name of readyVid.missing) whyNot.set(name, readyVid.filter || '');
                say(job, `⚠️ Lote ${bi + 1}: aún faltan en Flow tras esperar renderizado: ${readyVid.missing.join(', ')}${readyVid.filter ? `. ${readyVid.filter}` : ''}`);
              }
            }

            // STEP D: Download each clip in 1080p (strictly 1 upscaling job at a time) while overlapping:
            //   1) pre-sending next batch's Inicial_N images (0 cr) during the first upscale, AND
            //   2) running Gemini's video review of clip[i] while clip[i+1] upscales to 1080p in Flow.
            let clipsToVerify = videoBatch.filter((c) => !vidsPendingSkip.has(Number(c.clipNumber)));
            if (clipsToVerify.length === 0 && vidsBusyOnlySkip.length > 0) {
              await retryBusyVidsOnce(clipsToVerify);
              if (stopNow()) return;
            }
            let batchDownloadFailures = 0;
            // what Flow's filter blocked in this batch, for the message of the stop
            let filterNote = '';
            /** Flow did not make the new video of a clip: the one it has stays, still waiting for another, and the rest goes on. */
            const notRemade = (c: any, opts: { sameTake?: boolean } = {}) => {
              const n = Number(c.clipNumber);
              const st = stateOf(c);
              // one that never came is not one more try
              st.videoAttempts = Math.max(0, (st.videoAttempts || 0) - 1);
              if (opts.sameTake && st.paidAttemptReservation) {
                st.paidAttemptReservation = { ...st.paidAttemptReservation, skipRecovery: true };
              }
              if ((st.lastVideoEngine === 'FLOW_OMNI' && routeOf(c).isPeopleClip) || st.paidAttemptReservation) {
                settlePaidOmni(c, st, { kind: 'uncertain_or_failed' });
              }
              st.video = 'error';
              // … and what asked for it is all there again for the next run, with the clip of the folder known as the one
              // there is (after «Rehacer» nothing was known of it, and the list would show nothing of this)
              notMadeAgain(st);
              if (st.replaceVideo && !st.videoFile) st.videoFile = st.replaceVideo.file;
              st.note = noteWithSheet(st, `Flow no hizo otro video: se queda el que había. ${whyNot.get(flowVideoClipName(n, flowAspect)) || ''}`);
              say(job, `⚠️ Clip ${n}: ${st.note}`);
              saveJob(job);
            };
            for (let vRound = 0; vRound < MAX_VIDEO_ATTEMPTS && clipsToVerify.length > 0; vRound++) {
              if (stopNow()) return;
              const redoVideos: Array<{ clip: any; review: ClipReview }> = [];
              const pendingVideoReviews: Array<Promise<{ clip: any; review: ClipReview } | null>> = [];
              let pendingUpscale: { clipNum: number; vidName: string; beforeFiles: Map<string, number> } | null = null;
              batchDownloadFailures = 0;

              const kickUpscale = async (clipObj: any): Promise<{ error: string; missing?: boolean } | null> => {
                const cn = Number(clipObj.clipNumber);
                const rec = recoveredPaidClips.get(cn);
                const vn = rec?.mediaName || flowVideoClipName(cn, flowAspect);
                const projUrl = rec?.projectUrl || job.flowProjectUrl;
                say(job, `⬇️ Clip ${cn}: iniciando escalado y descarga 1080p en Flow${rec ? ` (${vn})` : ''}…`);
                const trig = await driver.triggerVideo1080pDownload(vn, flowDlDir, { projectUrl: projUrl });
                if (!trig.ok || !trig.beforeFiles) {
                  return { error: trig.error || 'No se pudo iniciar la descarga 1080p en Flow.', missing: trig.missing };
                }
                pendingUpscale = { clipNum: cn, vidName: vn, beforeFiles: trig.beforeFiles };
                return null;
              };

              const alreadySavedFile = (clipObj: any): string | null => {
                if (vRound !== 0 && !vidsSavedThisRound.has(Number(clipObj.clipNumber))) return null;
                const cst = stateOf(clipObj);
                if (cst.replaceVideo || cst.review || recoveredPaidClips.has(Number(clipObj.clipNumber)) || !cst.videoFile) return null;
                const fp = path.join(clipsDir, cst.videoFile);
                try {
                  if (fs.existsSync(fp) && fs.statSync(fp).size > 50_000) return cst.videoFile;
                } catch {}
                return null;
              };

              for (let idx = 0; idx < clipsToVerify.length; idx++) {
                if (stopNow()) return;
                const c = clipsToVerify[idx];
                const n = Number(c.clipNumber);
                const st = stateOf(c);
                const vidName = flowVideoClipName(n, flowAspect);
                job.current = { kind: 'video', clip: n, since: Date.now() };

                const stagedCand = stagedVidsCandidates.get(n);
                let savedFile = stagedCand ? '' : alreadySavedFile(c) || '';
                if (stagedCand) {
                  say(job, `🧪 Clip ${n}: revisando candidato de Google Vids antes de reemplazar el video actual…`);
                } else if (savedFile) {
                  say(job, `♻️ Clip ${n}: video 1080p ya guardado en disco (${savedFile}); pasando directo a revisión…`);
                } else {
                  if (!pendingUpscale || pendingUpscale.clipNum !== n) {
                    const err = await kickUpscale(c);
                    if (err?.missing && remade.has(n)) {
                      notRemade(c);
                      continue;
                    }
                    if (err) {
                      if (st.paidAttemptReservation || (st.lastVideoEngine === 'FLOW_OMNI' && routeOf(c).isPeopleClip)) {
                        settlePaidOmni(c, st, { kind: 'uncertain_or_failed' });
                      }
                      batchDownloadFailures += 1;
                      st.video = 'error';
                      const why = err.missing ? whyNot.get(vidName) : '';
                      st.note = why ? `Flow no hizo el video. ${why}` : err.error;
                      filterNote = filterNote || (why ? ` Clip ${n}: ${why}` : '');
                      say(job, `⚠️ Clip ${n}: ${st.note}`);
                      saveJob(job);
                      continue;
                    }
                  }

                  // While the first upscaled clip of this batch runs in Flow, pre-send the NEXT batch's 10 Inicial_N images (0 cr)
                  // so Flow generates them in parallel without ever running 2 upscaling jobs simultaneously!
                  // (what the project already has is not asked for: there would be two pictures with one name, and the old one
                  // would be taken for the new one)
                  const nextBatch = (clipBatches[bi + 1] || []).filter((x) => !existingVideos.found.has(pictureName(x)));
                  if (vRound === 0 && nextBatch.length && !preGeneratedImgBatches.has(bi + 1) && !(clipBatches[bi + 1] || []).some((x) => stateOf(x).redoPictures)) {
                    const nextNums = nextBatch.map((x) => Number(x.clipNumber));
                    say(
                      job,
                      `⚡ Aprovechando upscaling de Clip ${n}: pre-enviando ${nextBatch.length} imagen(es) inicial(es) del Lote ${bi + 2} (Clips ${nextNums[0]}–${nextNums[nextNums.length - 1]}, Nano Banana 3 · 0 cr)…`
                    );
                    for (const nc of nextBatch) {
                      const nst = stateOf(nc);
                      nst.image = 'working';
                      nst.imageAttempts += 1;
                    }
                    const preRes = await driver.sendPromptNonBlocking(
                      buildFlowInitialImagesBatchPrompt(
                        nextBatch.map((x) => ({
                          clipNumber: Number(x.clipNumber),
                          imagePrompt: cleanFlowPrompt(x.imagePrompt),
                          isStaticBroll: Boolean(x.isStaticBroll),
                          sheets: sheetsOf(x),
                        })),
                        flowAspect
                      )
                    );
                    if (preRes.ok) {
                      preGeneratedImgBatches.set(bi + 1, nextBatch.map(pictureName));
                    } else if (preRes.blocked) {
                      halted = true;
                      job.phase = 'error';
                      job.lastError = preRes.blockedReason || 'Google Flow pidió verificación en Chrome.';
                      say(job, `⚠️ ${job.lastError}`);
                      return;
                    }
                  }

                  const activeDl = pendingUpscale!;
                  pendingUpscale = null;
                  const dl = await driver.waitForDownloadedFile(activeDl.vidName, flowDlDir, activeDl.beforeFiles, {
                    timeoutMs: 5 * 60 * 1000,
                    shouldStop: stopNow,
                  });
                  if (!dl.ok || !dl.filePath) {
                    if (st.paidAttemptReservation || (st.lastVideoEngine === 'FLOW_OMNI' && routeOf(c).isPeopleClip)) {
                      settlePaidOmni(c, st, { kind: 'uncertain_or_failed' });
                    }
                    batchDownloadFailures += 1;
                    st.video = 'error';
                    st.note = dl.error || 'No se pudo descargar en 1080p desde Flow.';
                    say(job, `⚠️ Clip ${n}: ${st.note}`);
                    saveJob(job);
                    continue;
                  }
                  // Whatever the page of Flow showed, the same bytes as the clip to be replaced are that same take: it is not saved
                  // nor looked at as another one. Flow was asked for another, in this run or in one that stopped with the order
                  // out (`redoSent`): it did not make it. If nobody ever asked Flow for another, it is what there is, and it is said.
                  const had = st.replaceVideo ? fileHash(path.join(clipsDir, st.replaceVideo.file)) : '';
                  const sameTake = Boolean(had) && had === fileHash(dl.filePath);
                  if (sameTake && (remade.has(n) || Boolean(st.redoSent) || asksAgain(st))) {
                    fs.rmSync(dl.filePath, { force: true });
                    notRemade(c, { sameTake: true });
                    continue;
                  }
                  try {
                    const dataUrl = `data:video/mp4;base64,${fs.readFileSync(dl.filePath).toString('base64')}`;
                    const saved = await saveChecked('05_Clips_Video', `${pad(n)}_Clip_Flow_1080p_${slugFor(c)}`, dataUrl, 'video');
                    savedFile = saved.fileName;
                  } finally {
                    fs.rmSync(dl.filePath, { force: true });
                  }
                  st.video = 'done';
                  st.videoFile = savedFile;
                  if (!st.lastVideoEngine) st.lastVideoEngine = routeOf(c).isPeopleClip ? 'FLOW_OMNI' : 'FLOW_LOWER';
                  settlePaidOmni(c, st, { kind: 'saved_to_disk' });
                  recoveredPaidClips.delete(n);
                  st.replaceVideo = undefined;
                  // (the new one is in the folder: nothing is left asked, nor waiting for Flow)
                  st.redoAsked = st.redoPictures = st.redoReason = st.redoSent = undefined;
                  st.note = noteWithSheet(st, sameTake ? '⚠️ Es el mismo video que ya había: Flow lo tenía con ese nombre.' : pictureNotes.get(n));
                  st.updatedAt = Date.now();
                  deps.linkClipVideo?.(job.docId, root, n, savedFile);
                  say(job, `✅ Clip ${n}: guardado en 1080p (${savedFile}).`);
                }

                // Immediately kick off the NEXT clip's 1080p upscale BEFORE Gemini reviews the current clip
                // (strictly 1 upscale active at a time, fully overlapped with Gemini review!)
                if (idx + 1 < clipsToVerify.length && !stopNow() && !pendingUpscale && !stagedVidsCandidates.has(Number(clipsToVerify[idx + 1].clipNumber)) && !alreadySavedFile(clipsToVerify[idx + 1])) {
                  const nextErr = await kickUpscale(clipsToVerify[idx + 1]);
                  if (nextErr) {
                    say(job, `⚠️ Clip ${Number(clipsToVerify[idx + 1].clipNumber)}: aviso al pre-iniciar 1080p (${nextErr.error}); se reintentará.`);
                  }
                }

                if (!opts.review) {
                  saveJob(job);
                  continue;
                }

                // Fast local ffmpeg pre-filter (<2 s, 0 credits) + 4×4 contact sheet + Gemini web review (bounded 2–3 concurrent tabs).
                const savedFull = stagedCand ? stagedCand.tmpPath : path.join(clipsDir, savedFile);
                const labelFile = stagedCand ? `${stagedCand.fileNameBase}.mp4` : savedFile;
                const framesDir = path.join(dir, 'fotogramas', safeDocKey, `clip_${n}`);
                const prefilter = await inspectClipLocally(deps.ffmpegPath(), savedFull, c, runBackgroundProcess, {
                  skipCutCheck: Boolean(cameraTurnOf(c)),
                });
                const finalizeStagedDecision = async (review: ClipReview) => {
                  if (!stagedCand) return;
                  if (review.verdict === 'ok') {
                    const promoted = await saveChecked('05_Clips_Video', stagedCand.fileNameBase, stagedCand.dataUrl, 'video');
                    try {
                      fs.rmSync(stagedCand.tmpPath, { force: true });
                    } catch {}
                    stagedVidsCandidates.delete(n);
                    st.video = 'done';
                    st.videoFile = promoted.fileName;
                    st.lastVideoEngine = 'VIDS';
                    st.replaceVideo = undefined;
                    st.pendingCandidate = undefined;
                    st.waitingForVids = undefined;
                    st.redoAsked = st.redoPictures = st.redoReason = st.redoSent = undefined;
                    st.review = { ...review, videoFile: promoted.fileName };
                    st.reviews = [...(st.reviews || []).slice(0, -1), st.review].slice(-6);
                    st.note = noteWithSheet(st, pictureNotes.get(n));
                    st.updatedAt = Date.now();
                    syncClipHistory(job, c, st);
                    try {
                      deps.linkClipVideo?.(job.docId, root, n, promoted.fileName);
                    } catch (e) {
                      say(job, `⚠️ Clip ${n}: aprobado desde Vids, pero no se pudo enlazar automáticamente (${String((e as any)?.message || e).slice(0, 120)}).`);
                    }
                    say(job, `✅ Clip ${n}: candidato aprobado y guardado en 05_Clips_Video (${promoted.fileName}).`);
                  } else if (review.verdict === 'warn') {
                    // Skeptic R2 #4: a ⚠️ candidate NEVER overwrites an already-existing video; keep it aside for review!
                    stagedVidsCandidates.delete(n);
                    const keptOrig = st.replaceVideo?.file || st.videoFile;
                    st.video = 'done';
                    if (keptOrig) st.videoFile = keptOrig;
                    st.pendingCandidate = {
                      file: path.basename(stagedCand.tmpPath),
                      path: stagedCand.tmpPath,
                      verdict: 'warn',
                      reason: review.summary || 'Candidato con aviso ⚠️',
                      at: Date.now(),
                    };
                    st.updatedAt = Date.now();
                    syncClipHistory(job, c, st);
                    st.note = noteWithSheet(
                      st,
                      `⚠️ Candidato con aviso guardado aparte para revisar (${st.pendingCandidate.file}): el video anterior sigue intacto en 05_Clips_Video.`
                    );
                    say(job, `⚠️ Clip ${n}: ${st.note}`);
                  } else {
                    keepCopyOut(stagedCand.tmpPath, rejectDir);
                    try {
                      fs.rmSync(stagedCand.tmpPath, { force: true });
                    } catch {}
                    stagedVidsCandidates.delete(n);
                    st.video = 'pending';
                    st.note = noteWithSheet(st, `Candidato de Vids rechazado: el video anterior sigue intacto en 05_Clips_Video.`);
                  }
                };
                if (prefilter.reject) {
                  const review: ClipReview = {
                    verdict: 'bad',
                    cause: 'video',
                    objects: '',
                    people: '',
                    summary: prefilter.reason,
                    fix: prefilter.fix,
                    at: Date.now(),
                    videoFile: labelFile,
                  };
                  st.review = review;
                  st.reviews = [...(st.reviews || []), review].slice(-6);
                  say(job, `⚡ Clip ${n} (pre-filtro local): ❌ ${review.summary.slice(0, 220)}`);
                  if (vRound < MAX_VIDEO_ATTEMPTS - 1 && (st.videoAttempts || 0) < MAX_VIDEO_ATTEMPTS) {
                    if (routeOf(c).isPeopleClip) {
                      st.peopleFailedAttempts = (st.peopleFailedAttempts || 0) + 1;
                      if (!stagedCand && (st.lastVideoEngine === 'FLOW_OMNI' || (st.lastVideoEngine !== 'FLOW_LOWER' && /_Clip_Flow_1080p_/i.test(labelFile)))) {
                        st.flowPaidFailed = true;
                      }
                      syncClipHistory(job, c, st);
                    }
                    if (stagedCand) {
                      await finalizeStagedDecision(review);
                    } else {
                      const marker = replaceMarkerFor(clipsDir, labelFile);
                      keepCopyOut(savedFull, rejectDir);
                      if (marker) st.replaceVideo = marker;
                      st.video = 'pending';
                    }
                    redoVideos.push({ clip: c, review });
                  } else {
                    if (routeOf(c).isPeopleClip) {
                      st.peopleFailedAttempts = (st.peopleFailedAttempts || 0) + 1;
                      if (!stagedCand && (st.lastVideoEngine === 'FLOW_OMNI' || (st.lastVideoEngine !== 'FLOW_LOWER' && /_Clip_Flow_1080p_/i.test(labelFile)))) {
                        st.flowPaidFailed = true;
                      }
                      syncClipHistory(job, c, st);
                    }
                    if (stagedCand) await finalizeStagedDecision(review);
                    st.note = noteWithSheet(st, `❌ sigue mal tras ${MAX_VIDEO_ATTEMPTS} intentos: revísalo a mano.`);
                  }
                  saveJob(job);
                  continue;
                }

                job.current = { kind: 'review', clip: n, since: Date.now() };
                say(job, `🔍 Clip ${n}: Gemini revisa el video 1080p con hoja 4×4…`);
                const clipDur = prefilter.durationSec || clipSeconds(c, fallbackSec);
                const frames = await reviewFrames(deps.ffmpegPath(), savedFull, framesDir, runBackgroundProcess, {
                  durationSec: clipDur,
                });
                const frameTimes = frames.flatMap((f) => f.times || [f.t]);
                const initTmp = tempImgFiles.get(n);
                let reviewFiles = [savedFull, ...(initTmp && fs.existsSync(initTmp) ? [initTmp] : []), ...frames.map((f) => f.file)];
                let continuityRefs: Array<{ tag: string; category?: string }> | undefined;
                if (refCacheOn()) {
                  const strip = await prepareClipRefStrip({
                    storeRoot: refCacheRoot,
                    docId: job.docId,
                    docFolder: root,
                    docReferences: Array.isArray(doc.references) ? doc.references : [],
                    clip: c,
                    extraTags: tagsOf(c),
                    preferCache: true,
                    outJpgPath: path.join(framesDir, 'tira_refs.jpg'),
                    ffmpegBin: deps.ffmpegPath(),
                  });
                  if (strip.stripPath && refCacheOn()) {
                    const merged = mergeStripIntoVideoReviewAttachments({
                      baseFiles: reviewFiles,
                      frames,
                      stripPath: strip.stripPath,
                      enabled: refCacheOn(),
                    });
                    if (merged.stripAttached) {
                      reviewFiles = merged.files;
                      continuityRefs = strip.refs;
                    }
                  }
                }
                const revPrompt = reviewPromptFor(c, frameTimes, {
                  durationSec: clipDur,
                  contactSheet: frames.some((f) => f.contactSheet),
                  localNotes: prefilter.notes,
                  continuityRefs,
                });
                const clipVideoFile = labelFile;
                pendingVideoReviews.push(
                  (async () => {
                    let rev: OrderOutcome;
                    try {
                      rev = await orderWithPatience('REVIEW', revPrompt, reviewFiles, REVIEW_TIMEOUT_MS);
                    } finally {
                      try {
                        fs.rmSync(framesDir, { recursive: true, force: true });
                      } catch {}
                    }
                    if (stopNow()) return null;
                    if (!rev.ok || !rev.text) {
                      const why = `Revisión: ${String(rev.error || 'sin respuesta').slice(0, 180)}`;
                      if (st.lastVideoEngine === 'VIDS') deps.noteVidsIssue?.(why);
                      if (stagedCand) {
                        // Skeptic R2 #5: NEVER delete an unreviewed replacement candidate; keep it marked «por revisar».
                        stagedVidsCandidates.delete(n);
                        st.video = 'pending';
                        st.pendingCandidate = {
                          file: path.basename(stagedCand.tmpPath),
                          path: stagedCand.tmpPath,
                          verdict: 'unreviewed',
                          reason: why,
                          at: Date.now(),
                        };
                        st.note = noteWithSheet(
                          st,
                          `🧪 Candidato de Google Vids guardado aparte por revisar (${st.pendingCandidate.file}; ${why}): el video anterior sigue intacto en 05_Clips_Video.`
                        );
                        say(job, `⚠️ Clip ${n}: ${st.note}`);
                        saveJob(job);
                        giveUpOnLimit(rev);
                        return null;
                      }
                      if (giveUpOnLimit(rev)) return null;
                      st.note = noteWithSheet(st, why);
                      say(job, `⚠️ Clip ${n}: no se pudo revisar (${why}).`);
                      saveJob(job);
                      return null;
                    }
                    const review: ClipReview = { ...parseReview(rev.text), at: Date.now(), videoFile: clipVideoFile };
                    st.review = review;
                    st.reviews = [...(st.reviews || []), review].slice(-6);
                    // Skeptic #2: record Vids adaptive success ONLY after favorable review; any warn/bad lowers limit to 1.
                    if (st.lastVideoEngine === 'VIDS') {
                      if (review.verdict === 'ok') deps.noteVidsSuccess?.();
                      else deps.noteVidsIssue?.(String(review.summary || `veredicto ${review.verdict}`));
                    }
                    const icon = review.verdict === 'ok' ? '✅' : review.verdict === 'warn' ? '⚠️' : '❌';
                    say(job, `${icon} Clip ${n}: ${review.summary.slice(0, 220)}`);
                    if (review.verdict === 'bad' && vRound < MAX_VIDEO_ATTEMPTS - 1 && (st.videoAttempts || 0) < MAX_VIDEO_ATTEMPTS) {
                      if (routeOf(c).isPeopleClip) {
                        st.peopleFailedAttempts = (st.peopleFailedAttempts || 0) + 1;
                        if (!stagedCand && (st.lastVideoEngine === 'FLOW_OMNI' || (st.lastVideoEngine !== 'FLOW_LOWER' && /_Clip_Flow_1080p_/i.test(clipVideoFile)))) {
                          st.flowPaidFailed = true;
                        }
                        syncClipHistory(job, c, st);
                      }
                      if (stagedCand) {
                        await finalizeStagedDecision(review);
                      } else {
                        const marker = replaceMarkerFor(clipsDir, clipVideoFile);
                        keepCopyOut(savedFull, rejectDir);
                        if (marker) st.replaceVideo = marker;
                        st.video = 'pending';
                      }
                      saveJob(job);
                      return { clip: c, review };
                    }
                    if (review.verdict === 'bad') {
                      if (routeOf(c).isPeopleClip) {
                        st.peopleFailedAttempts = (st.peopleFailedAttempts || 0) + 1;
                        if (!stagedCand && (st.lastVideoEngine === 'FLOW_OMNI' || (st.lastVideoEngine !== 'FLOW_LOWER' && /_Clip_Flow_1080p_/i.test(clipVideoFile)))) {
                          st.flowPaidFailed = true;
                        }
                        syncClipHistory(job, c, st);
                      }
                      if (stagedCand) await finalizeStagedDecision(review);
                      st.note = noteWithSheet(st, `❌ sigue mal tras ${MAX_VIDEO_ATTEMPTS} intentos: revísalo a mano.`);
                    } else if (stagedCand) {
                      await finalizeStagedDecision(review);
                    }
                    saveJob(job);
                    return null;
                  })()
                );
              }

              if (pendingVideoReviews.length > 0) {
                const parallelResults = await Promise.all(pendingVideoReviews);
                if (stopNow()) return;
                for (const item of parallelResults) if (item) redoVideos.push(item);
              }

              if (redoVideos.length === 0) {
                if (!vidsBusyRetried && vidsBusyOnlySkip.length > 0 && !vidsUnavailableReason && !stopNow()) {
                  vidsSavedThisRound.clear();
                  const retriedBusy: any[] = [];
                  await retryBusyVidsOnce(retriedBusy);
                  if (stopNow()) return;
                  if (retriedBusy.length === 0) break;
                  clipsToVerify = retriedBusy;
                  continue;
                }
                break;
              }

              // Ensure any pre-sent next-batch image generation finished before sending redo prompts in Flow chat
              if (preGeneratedImgBatches.has(bi + 1)) {
                await driver.waitForAgentIdle({ timeoutMs: 7 * 60 * 1000, shouldStop: stopNow });
                // the order that goes out now starts the count of blocked results again: what the one sent ahead lost is read first
                if (!aheadFilter.has(bi + 1) && !stopNow()) {
                  const ahead = await driver.findExistingMediaNames(preGeneratedImgBatches.get(bi + 1)!, { projectUrl: job.flowProjectUrl, maxScrollPx: 24000 }).catch(() => null);
                  aheadFilter.set(bi + 1, ahead?.filter || '');
                }
              }

              // If any failed video was caused by the initial image, delete & redo those initial images first
              const imgCauseItems = redoVideos.filter((x) => x.review.cause === 'imagen' && (stateOf(x.clip).imageChecks || 0) < MAX_IMAGE_CHECKS);
              if (imgCauseItems.length > 0) {
                say(job, `🔁 Lote ${bi + 1}: borrando y rehaciendo ${imgCauseItems.length} imagen(es) inicial(es) que causaron fallo en video…`);
                const imgRedoPrompt = buildFlowDeleteAndRedoPrompt(
                  imgCauseItems.map((x) => ({
                    oldName: flowInitialImageName(Number(x.clip.clipNumber), flowAspect, false),
                    kind: 'image' as const,
                    fixReason: redoReasonFrom(x.review),
                    prompt: cleanFlowPrompt(x.clip.imagePrompt),
                    modelLabel: 'Nano Banana 3',
                    sheets: sheetsOf(x.clip),
                  })),
                  flowAspect
                );
                const again = imgCauseItems.map((x) => pictureName(x.clip));
                const rImg = await driver.sendPromptAndWait(imgRedoPrompt, { timeoutMs: 6 * 60 * 1000, shouldStop: stopNow, again, projectUrl: job.flowProjectUrl });
                if (rImg.blocked) {
                  halted = true;
                  job.phase = 'error';
                  job.lastError = rImg.blockedReason || 'Google Flow pidió verificación en Chrome.';
                  say(job, `⚠️ ${job.lastError}`);
                  return;
                }
                const redone = await driver.waitForMediaItemsReady(again, { projectUrl: job.flowProjectUrl, timeoutMs: 6 * 60 * 1000, shouldStop: stopNow });
                await startsAgain(imgCauseItems.map((x) => x.clip), redone?.missing);
                if (halted) return;
                const lostImgRedo = await lostPictures(imgCauseItems.map((x) => x.clip), redone, true);
                for (const x of imgCauseItems) {
                  if (routeOf(x.clip).route !== 'VIDS') continue;
                  const cn = Number(x.clip.clipNumber);
                  // Drop the OLD temp image first so a failed download NEVER animates the stale picture!
                  clearBatchTempImage(cn);
                  const freshData = lostImgRedo.has(cn)
                    ? ''
                    : await driver.fetchMediaImageDataUrl(flowInitialImageName(cn, flowAspect, false), job.flowProjectUrl);
                  const freshTmp = freshData ? await writeTempImageFromDataUrl(freshData, `init_${cn}_vids_redo`) : '';
                  if (freshTmp) {
                    setBatchTempImage(cn, freshTmp);
                  } else {
                    vidsMissingFreshImg.add(cn);
                    const cst = stateOf(x.clip);
                    cst.video = 'pending';
                    cst.waitingForVids = { reason: 'No se pudo descargar la imagen inicial corregida', at: Date.now() };
                    cst.note = noteWithSheet(cst, '⏳ No se pudo descargar la imagen inicial corregida para Google Vids: no se anima la imagen vieja ni se gasta intento.');
                    say(job, `⚠️ Clip ${cn}: ${cst.note}`);
                    saveJob(job);
                  }
                }
              }

              vidsSavedThisRound.clear();
              const nextClipsToVerify: any[] = [];
              const redoVids = redoVideos.filter((x) => routeOf(x.clip).route === 'VIDS' && !vidsMissingFreshImg.has(Number(x.clip.clipNumber)));
              const redoFlow = redoVideos.filter((x) => routeOf(x.clip).route !== 'VIDS');

              for (const x of redoVids) {
                if (stopNow()) return;
                const vr = await runVidsClipInFlowAuto(x.clip, stateOf(x.clip));
                if (vr === 'stop') return;
                if (vr === 'ok') {
                  vidsSavedThisRound.add(Number(x.clip.clipNumber));
                  nextClipsToVerify.push(x.clip);
                }
              }
              await retryBusyVidsOnce(nextClipsToVerify);
              if (stopNow()) return;

              if (redoFlow.length > 0) {
                const redoFlowDelete = redoFlow.filter((x) => {
                  const n = Number(x.clip.clipNumber);
                  const last = stateOf(x.clip).lastVideoEngine;
                  return existingVideos.found.has(flowVideoClipName(n, flowAspect)) || last === 'FLOW_LOWER' || last === 'FLOW_OMNI';
                });
                const redoFlowDeleteSet = new Set(redoFlowDelete.map((x) => Number(x.clip.clipNumber)));
                const redoFlowFresh = redoFlow.filter((x) => !redoFlowDeleteSet.has(Number(x.clip.clipNumber)));
                const redoFlowFreshLower = redoFlowFresh.filter((x) => routeOf(x.clip).route === 'FLOW_LOWER');
                const redoFlowFreshOmni = redoFlowFresh.filter((x) => routeOf(x.clip).route === 'FLOW_OMNI');

                const redoFlowDeleteLower = redoFlowDelete.filter((x) => routeOf(x.clip).route === 'FLOW_LOWER');
                const redoFlowDeleteOmni = redoFlowDelete.filter((x) => routeOf(x.clip).route === 'FLOW_OMNI');
                for (const dGroup of [
                  {
                    list: redoFlowDeleteLower,
                    engineTag: 'FLOW_LOWER' as const,
                    modelLabel: 'Veo 3.1 - Lite [Lower Priority]',
                    maxCreditsPerItem: 0,
                  },
                  {
                    list: redoFlowDeleteOmni,
                    engineTag: 'FLOW_OMNI' as const,
                    modelLabel: 'Omni 1.2 Flash',
                    maxCreditsPerItem: FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO,
                  },
                ]) {
                  if (dGroup.list.length === 0) continue;
                  say(job, `🔁 Lote ${bi + 1}: borrando ${dGroup.list.length} clip(s) con ❌ en Flow (${dGroup.modelLabel}) y regenerando…`);
                  const vidRedoPrompt = buildFlowDeleteAndRedoPrompt(
                    dGroup.list.map((x) => {
                      const n = Number(x.clip.clipNumber);
                      return {
                        oldName: flowVideoClipName(n, flowAspect),
                        kind: 'video' as const,
                        fixReason: redoReasonFrom(x.review),
                        prompt: cleanFlowPrompt(x.clip.videoPrompt || x.clip.imagePrompt),
                        modelLabel: dGroup.modelLabel,
                        startingFrame: flowInitialImageName(n, flowAspect, false),
                        durationSec: clipSeconds(x.clip, fallbackSec),
                      };
                    }),
                    flowAspect
                  );
                  const prevStates = new Map<number, { engine: ClipJobState['lastVideoEngine']; attempts: number }>();
                  for (const x of dGroup.list) {
                    const cn = Number(x.clip.clipNumber);
                    const cst = stateOf(x.clip);
                    prevStates.set(cn, { engine: cst.lastVideoEngine, attempts: cst.videoAttempts });
                    cst.videoAttempts += 1;
                    cst.lastVideoEngine = dGroup.engineTag;
                    remade.add(cn);
                  }
                  const againDelVids = dGroup.list.map((x) => flowVideoClipName(Number(x.clip.clipNumber), flowAspect));
                  const runDelSend = () =>
                    sendAgain(dGroup.list.map((x) => x.clip), () =>
                      driver.sendPromptAndWait(vidRedoPrompt, {
                        timeoutMs: 12 * 60 * 1000,
                        shouldStop: stopNow,
                        again: againDelVids,
                        projectUrl: job.flowProjectUrl,
                        maxCreditsPerItem: dGroup.maxCreditsPerItem,
                        maxTotalCredits: dGroup.list.length * dGroup.maxCreditsPerItem,
                      })
                    );
                  const rVid =
                    dGroup.engineTag === 'FLOW_OMNI'
                      ? await sendPaidOmni(dGroup.list.map((x) => x.clip), prevStates, { deleteRemadeOnBlocked: true }, runDelSend)
                      : await runDelSend();
                  if (dGroup.engineTag !== 'FLOW_OMNI' && (rVid.blocked || (!rVid.ok && !rVid.sent))) {
                    for (const x of dGroup.list) {
                      const cn = Number(x.clip.clipNumber);
                      const prev = prevStates.get(cn)!;
                      const cst = stateOf(x.clip);
                      cst.lastVideoEngine = prev.engine;
                      if (rVid.blocked) {
                        cst.video = 'pending';
                        cst.videoAttempts = prev.attempts;
                        remade.delete(cn);
                      }
                    }
                  }
                  if (rVid.blocked) {
                    halted = true;
                    job.phase = 'error';
                    job.lastError = rVid.blockedReason || 'Google Flow pidió verificación en Chrome.';
                    say(job, `⚠️ ${job.lastError}`);
                    saveJob(job);
                    return;
                  }
                  saveJob(job);
                  const unsent = !rVid.ok && !rVid.sent ? rVid.error || 'Flow no recibió el pedido.' : '';
                  const redoneVids = unsent ? undefined : await driver.waitForMediaItemsReady(againDelVids, { projectUrl: job.flowProjectUrl, timeoutMs: 12 * 60 * 1000, shouldStop: stopNow });
                  for (const name of againDelVids) whyNot.set(name, unsent || (redoneVids?.missing?.includes(name) && redoneVids.filter) || '');
                  for (const x of dGroup.list) nextClipsToVerify.push(x.clip);
                }

                for (const fGroup of [
                  {
                    list: redoFlowFreshLower,
                    model: 'VEO_3_1_LITE_LOWER_PRIORITY' as const,
                    label: 'Veo 3.1 - Lite [Lower Priority] (0 cr)',
                    engineTag: 'FLOW_LOWER' as const,
                    maxCreditsPerItem: 0,
                  },
                  {
                    list: redoFlowFreshOmni,
                    model: 'OMNI_1_1_FLASH' as const,
                    label: `Omni 1.2 Flash (intento 3 · máx ${FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO} cr c/u)`,
                    engineTag: 'FLOW_OMNI' as const,
                    maxCreditsPerItem: FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO,
                  },
                ]) {
                  if (fGroup.list.length === 0) continue;
                  say(job, `🎬 Lote ${bi + 1}: generando ${fGroup.list.length} clip(s) sin copia en Flow con ${fGroup.label}…`);
                  const prevStates = new Map<number, { engine: ClipJobState['lastVideoEngine']; attempts: number }>();
                  for (const x of fGroup.list) {
                    const cn = Number(x.clip.clipNumber);
                    const cst = stateOf(x.clip);
                    prevStates.set(cn, { engine: cst.lastVideoEngine, attempts: cst.videoAttempts });
                    cst.videoAttempts += 1;
                    cst.lastVideoEngine = fGroup.engineTag;
                    remade.add(cn);
                  }
                  const freshNames = fGroup.list.map((x) => flowVideoClipName(Number(x.clip.clipNumber), flowAspect));
                  const runFreshSend = () =>
                    sendAgain(fGroup.list.map((x) => x.clip), () =>
                      driver.sendPromptAndWait(
                        buildFlowVideosBatchPrompt(
                          fGroup.list.map((x) => ({
                            clipNumber: Number(x.clip.clipNumber),
                            videoPrompt: cleanFlowPrompt(x.clip.videoPrompt || x.clip.imagePrompt),
                            durationSec: clipSeconds(x.clip, fallbackSec),
                          })),
                          fGroup.model,
                          flowAspect
                        ),
                        {
                          timeoutMs: 12 * 60 * 1000,
                          shouldStop: stopNow,
                          projectUrl: job.flowProjectUrl,
                          maxCreditsPerItem: fGroup.maxCreditsPerItem,
                          maxTotalCredits: fGroup.list.length * fGroup.maxCreditsPerItem,
                        }
                      )
                    );
                  const rFresh =
                    fGroup.engineTag === 'FLOW_OMNI'
                      ? await sendPaidOmni(fGroup.list.map((x) => x.clip), prevStates, { deleteRemadeOnBlocked: true }, runFreshSend)
                      : await runFreshSend();
                  if (fGroup.engineTag !== 'FLOW_OMNI' && (rFresh.blocked || (!rFresh.ok && !rFresh.sent))) {
                    for (const x of fGroup.list) {
                      const cn = Number(x.clip.clipNumber);
                      const prev = prevStates.get(cn)!;
                      const cst = stateOf(x.clip);
                      cst.lastVideoEngine = prev.engine;
                      if (rFresh.blocked) {
                        cst.video = 'pending';
                        cst.videoAttempts = prev.attempts;
                        remade.delete(cn);
                      }
                    }
                  }
                  if (rFresh.blocked) {
                    halted = true;
                    job.phase = 'error';
                    job.lastError = rFresh.blockedReason || 'Google Flow pidió verificación en Chrome.';
                    say(job, `⚠️ ${job.lastError}`);
                    saveJob(job);
                    return;
                  }
                  saveJob(job);
                  const unsentFresh = !rFresh.ok && !rFresh.sent ? rFresh.error || 'Flow no recibió el pedido.' : '';
                  const redoneFresh = unsentFresh ? undefined : await driver.waitForMediaItemsReady(freshNames, { projectUrl: job.flowProjectUrl, timeoutMs: 12 * 60 * 1000, shouldStop: stopNow });
                  for (const name of freshNames) whyNot.set(name, unsentFresh || (redoneFresh?.missing?.includes(name) && redoneFresh.filter) || '');
                  for (const x of fGroup.list) nextClipsToVerify.push(x.clip);
                }
              }

              clipsToVerify = nextClipsToVerify;
            }

            if (batchDownloadFailures > 0) {
              halted = true;
              job.phase = 'error';
              job.lastError = `Lote ${bi + 1} (${rangeLabel}): fallaron ${batchDownloadFailures} descarga(s) 1080p en Flow; se pausa antes de avanzar al siguiente lote.${filterNote}`;
              say(job, `⛔ ${job.lastError}`);
              saveJob(job);
              return;
            }
            say(job, `🏁 Lote ${bi + 1}/${clipBatches.length} (${rangeLabel}) cerrado en 1080p.`);
          } finally {
            batchClosed = true;
            cancelPendingPreAnimate('Lote cerrado.', false);
            if (activeFlowTempImages.get(job.docId) === tempImgFiles) activeFlowTempImages.delete(job.docId);
            // Skeptic R2 #5: closing/stopping a batch NEVER deletes an unreviewed replacement candidate; keep it marked «por revisar».
            let keptStaged = false;
            for (const [cn, cand] of stagedVidsCandidates.entries()) {
              const cst = job.clips[String(cn)];
              if (cst) {
                if (cst.video === 'working') cst.video = 'pending';
                cst.pendingCandidate = {
                  file: path.basename(cand.tmpPath),
                  path: cand.tmpPath,
                  verdict: 'unreviewed',
                  reason: 'Lote cerrado antes de terminar la revisión.',
                  at: Date.now(),
                };
                cst.note = noteWithSheet(
                  cst,
                  `🧪 Candidato de Google Vids guardado aparte por revisar (${cst.pendingCandidate.file}): el lote se cerró antes de revisar y el video anterior sigue intacto.`
                );
                keptStaged = true;
              }
            }
            stagedVidsCandidates.clear();
            if (keptStaged) saveJob(job);
            // Initial images never stay on disk: clean up temporary review copies for this closed batch
            for (const tmpPath of tempImgFiles.values()) {
              try {
                fs.rmSync(tmpPath, { force: true });
              } catch {}
            }
          }
        }

        // ---- CINEMA_DIRECTION_V2: «portal» scenes (12/23/2026) ----
        // Each one is two still plates in Flow (Nano Banana 3, 0 cr) and NO video: Veo and Omni deform glass,
        // reflections and faces on that move. Both plates are saved in 05_Clips_Video and the scene's clip is put
        // together from them on this Mac (server/portalClip.ts). A video already there for the scene (this montage, or
        // a real render saved by hand) means the scene is finished.
        // They go AFTER the normal batches: a montage takes minutes, and nothing that goes wrong here may hold them.
        const pendingPortals = portalClips.filter((c) => {
          const st = stateOf(c);
          const v = clipVideoOf(listDir(clipsDir), Number(c.clipNumber));
          if (!v || isPendingReplace(st.replaceVideo, clipsDir, v)) return true;
          st.image = 'done';
          st.video = 'done';
          st.videoFile = v;
          return false;
        });
        type PortalPlate = { clip: any; n: number; plate: 'A' | 'B'; name: string; prompt: string };
        const plateSheets = (p: PortalPlate) => sheetsOf(p.clip, p.plate === 'A' ? 'start' : 'end');
        const platesAgain = (list: PortalPlate[], missing: string[] | undefined): Promise<void> =>
          askAgain(
            list.map((p) => ({ clip: p.clip, name: p.name, side: p.plate === 'A' ? 'start' : 'end' })),
            missing,
            (names) => buildFlowPortalPlatesBatchPrompt(list.filter((p) => names.has(p.name)).map((p) => ({ clipNumber: p.n, plate: p.plate, prompt: p.prompt, sheets: plateSheets(p) })), flowAspect)
          );
        for (const group of chunkFlowBatch(pendingPortals, 5)) {
          if (stopNow()) return;
          const groupLabel = group.map((c) => Number(c.clipNumber)).join(', ');
          let plates: PortalPlate[] = [];
          const withoutPrompt = new Set<number>();
          let lostPlates = new Map<string, { why: string }>();
          for (const c of group) {
            const n = Number(c.clipNumber);
            const st = stateOf(c);
            // an earlier try's note says nothing about this one, except a plate left marked for the producer to look at
            st.note = noteWithSheet(st, st.imageCheck?.gaveUp ? 'Una placa quedó marcada con ❌ en la revisión: mírala antes de usar el clip.' : '');
            const prompts = portalPlatesOf(c);
            if (prompts.a.length <= 20 || prompts.b.length <= 20) {
              st.image = 'error';
              st.note = `Escena portal sin sus dos placas: falta el prompt de la Placa ${prompts.a.length <= 20 ? 'A' : 'B'}.`;
              say(job, `⚠️ Clip ${n} (portal): ${st.note}`);
              withoutPrompt.add(n);
              continue;
            }
            const files = listDir(clipsDir);
            for (const plate of ['A', 'B'] as const) {
              if (portalPlateFileOf(files, n, plate)) continue;
              plates.push({ clip: c, n, plate, name: flowPortalPlateName(n, flowAspect, plate), prompt: plate === 'A' ? prompts.a : prompts.b });
            }
          }
          if (plates.length) {
            const existingPlates = await driver.findExistingMediaNames(
              plates.map((p) => p.name),
              { projectUrl: job.flowProjectUrl }
            );
            const missingPlates = plates.filter((p) => !existingPlates.found.has(p.name));
            if (missingPlates.length) {
              for (const c of Array.from(new Set(missingPlates.map((p) => p.clip)))) {
                const st = stateOf(c);
                st.image = 'working';
                st.imageAttempts += 1;
              }
              job.current = { kind: 'image', clip: missingPlates[0].n, since: Date.now() };
              say(job, `🌀 Escenas portal (clips ${groupLabel}): enviando ${missingPlates.length} placa(s) a Flow (Nano Banana 3 · 0 cr, sin video)…`);
              const plateRes = await driver.sendPromptAndWait(
                buildFlowPortalPlatesBatchPrompt(
                  missingPlates.map((p) => ({ clipNumber: p.n, plate: p.plate, prompt: p.prompt, sheets: plateSheets(p) })),
                  flowAspect
                ),
                { timeoutMs: 7 * 60 * 1000, shouldStop: stopNow }
              );
              if (plateRes.blocked) {
                halted = true;
                job.phase = 'error';
                job.lastError = plateRes.blockedReason || 'Google Flow pidió verificación en Chrome.';
                say(job, `⚠️ ${job.lastError}`);
                return;
              }
              if (stopNow()) {
                // «Parar» while Flow was working: these scenes stay to be made, without an error
                for (const c of Array.from(new Set(missingPlates.map((p) => p.clip)))) stateOf(c).image = 'pending';
                saveJob(job);
                return;
              }
              if (!plateRes.ok) {
                for (const c of Array.from(new Set(missingPlates.map((p) => p.clip)))) {
                  const st = stateOf(c);
                  st.image = 'error';
                  st.note = plateRes.error || 'Flow no generó las placas del portal.';
                }
                say(job, `⚠️ Escenas portal (clips ${groupLabel}): ${plateRes.error || 'Flow no generó las placas.'}`);
                saveJob(job);
                // the plates Flow already had, and the scenes with both plates in the folder, go on
                plates = plates.filter((p) => !missingPlates.includes(p));
              } else {
                if (plateRes.projectUrl) job.flowProjectUrl = plateRes.projectUrl;
                if (plateRes.chatUrl) job.flowChatUrl = plateRes.chatUrl;
                const madePlates = await driver.waitForMediaItemsReady(
                  plates.map((p) => p.name),
                  { projectUrl: job.flowProjectUrl, timeoutMs: 6 * 60 * 1000, shouldStop: stopNow }
                );
                await platesAgain(missingPlates, madePlates?.missing);
                if (halted) return;
                lostPlates = await neverCame(madePlates);
              }
            } else {
              say(job, `♻️ Escenas portal (clips ${groupLabel}): sus placas ya existen en Flow; pasando a revisarlas y guardarlas.`);
            }

            // Each plate is looked at by Gemini (when the review is on) and a ❌ is deleted and made again, as the
            // initial images; then both are saved in the documentary's folder.
            const plateData = new Map<string, string>();
            const plateNotes = new Map<number, string>();
            // the last check of each plate; the clip shows the worse of its plates' last checks
            const lastPlateCheck = new Map<string, ImageCheck>();
            const worstCheckOf = (n: number): ImageCheck | undefined => {
              const rank: Record<string, number> = { bad: 2, warn: 1, ok: 0 };
              let worst: ImageCheck | undefined;
              for (const q of plates) {
                if (q.n !== n) continue;
                const ck = lastPlateCheck.get(q.name);
                if (ck && (!worst || (rank[ck.verdict] ?? 0) > (rank[worst.verdict] ?? 0))) worst = ck;
              }
              return worst;
            };
            let toCheck = plates;
            for (let round = 0; round < MAX_IMAGE_CHECKS && toCheck.length > 0; round++) {
              if (stopNow()) return;
              const redoPlates: Array<{ plate: PortalPlate; reason: string }> = [];
              for (const p of toCheck) {
                if (stopNow()) return;
                const dataUrl = await driver.fetchMediaImageDataUrl(p.name, job.flowProjectUrl);
                if (!dataUrl) continue;
                plateData.set(p.name, dataUrl);
                if (!imageCheckOn || imageChecksOff()) continue;
                const tmpPath = await writeTempImageFromDataUrl(dataUrl, `placa${p.plate}_${p.n}_r${round}`);
                if (!tmpPath) continue;
                try {
                  job.current = { kind: 'review', clip: p.n, since: Date.now() };
                  say(job, `🔎 Clip ${p.n} (portal): Gemini revisa la Placa ${p.plate} (${round + 1}/${MAX_IMAGE_CHECKS})…`);
                  const seenWith = await sheetsToReview(plateSheets(p));
                  const t0 = Date.now();
                  const rev = await orderWithPatience(
                    'REVIEW',
                    imageReviewPrompt({
                      what:
                        p.plate === 'A'
                          ? 'la placa A de una escena «portal» de un documental histórico: una imagen fija del lado de acá de un cristal, espejo, ojo, superficie de agua o abertura, con esa superficie centrada en el encuadre'
                          : 'la placa B de una escena «portal» de un documental histórico: una imagen fija de lo que hay justo al otro lado del cristal, espejo, ojo, agua o abertura',
                      imagePrompt: p.prompt,
                      videoPrompt: '',
                      refNames: seenWith.map((x) => x.who),
                      people: true,
                    }),
                    [tmpPath, ...seenWith.map((x) => x.file)],
                    IMAGE_REVIEW_TIMEOUT_MS
                  );
                  const ms = Date.now() - t0;
                  if (stopNow()) return;
                  if (rev.ok && rev.text) {
                    const check: ImageCheck = { ...parseImageReview(rev.text), file: p.name, hash: fileHash(tmpPath), at: Date.now(), ms };
                    const st = stateOf(p.clip);
                    lastPlateCheck.set(p.name, check);
                    st.imageCheck = worstCheckOf(p.n) || check;
                    st.imageChecks = (st.imageChecks || 0) + 1;
                    stats.checked += 1;
                    stats.ms += ms;
                    const icon = check.verdict === 'ok' ? '✅' : check.verdict === 'warn' ? '⚠️' : '❌';
                    say(job, `${icon} Clip ${p.n} · Placa ${p.plate}: ${check.summary.slice(0, 200)} (${Math.round(ms / 1000)} s)`);
                    if (check.verdict === 'bad') {
                      stats.rejected += 1;
                      if (round < MAX_IMAGE_CHECKS - 1) {
                        redoPlates.push({ plate: p, reason: redoReasonFrom(check) });
                      } else {
                        check.gaveUp = true;
                        stats.gaveUp += 1;
                        const before = plateNotes.get(p.n);
                        plateNotes.set(p.n, `${before ? `${before} ` : ''}La Placa ${p.plate} sigue mal tras ${MAX_IMAGE_CHECKS} imágenes: mírala antes de usar el clip.`);
                        say(job, `⚠️ Clip ${p.n}: la Placa ${p.plate} sigue mal tras ${MAX_IMAGE_CHECKS} imágenes; se continúa marcada para revisión.`);
                      }
                    }
                  } else if (giveUpOnLimit(rev)) {
                    return;
                  }
                } finally {
                  fs.rmSync(tmpPath, { force: true });
                }
                saveJob(job);
              }
              if (redoPlates.length === 0) break;
              stats.remade += redoPlates.length;
              say(job, `🔁 Escenas portal: pidiendo a Flow borrar y rehacer ${redoPlates.length} placa(s) con ❌ (Nano Banana 3 · 0 cr)…`);
              const again = redoPlates.map((x) => x.plate.name);
              const redoPlatesRes = await driver.sendPromptAndWait(
                buildFlowDeleteAndRedoPrompt(
                  redoPlates.map((x) => ({
                    oldName: x.plate.name,
                    kind: 'image' as const,
                    fixReason: x.reason,
                    prompt: `${x.plate.prompt} [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]`,
                    modelLabel: 'Nano Banana 3',
                    sheets: plateSheets(x.plate),
                  })),
                  flowAspect
                ),
                { timeoutMs: 6 * 60 * 1000, shouldStop: stopNow, again, projectUrl: job.flowProjectUrl }
              );
              if (redoPlatesRes.blocked) {
                halted = true;
                job.phase = 'error';
                job.lastError = redoPlatesRes.blockedReason || 'Google Flow pidió verificación en Chrome.';
                say(job, `⚠️ ${job.lastError}`);
                return;
              }
              if (stopNow()) return;
              if (!redoPlatesRes.ok) say(job, `⚠️ Escenas portal: ${redoPlatesRes.error || 'Flow no confirmó las placas rehechas'}; se mira lo que haya en Flow.`);
              const redonePlates = await driver.waitForMediaItemsReady(again, { projectUrl: job.flowProjectUrl, timeoutMs: 6 * 60 * 1000, shouldStop: stopNow });
              await platesAgain(redoPlates.map((x) => x.plate), redonePlates?.missing);
              if (halted) return;
              const notRedone = await neverCame(redonePlates);
              for (const { plate: p } of redoPlates) {
                const gone = notRedone.get(p.name);
                if (gone) {
                  // Flow did not make another: the one that was turned down is the one there is
                  const check = lastPlateCheck.get(p.name);
                  if (check) check.gaveUp = true;
                  stats.gaveUp += 1;
                  const note = `La Placa ${p.plate} salió con un fallo y Flow no hizo otra: mírala antes de usar el clip. ${gone.why}`.trim();
                  plateNotes.set(p.n, [plateNotes.get(p.n), note].filter(Boolean).join(' '));
                  say(job, `⚠️ Clip ${p.n}: ${note}`);
                  continue;
                }
                // the ❌ was about the picture that is gone
                plateData.delete(p.name);
                lastPlateCheck.delete(p.name);
                stateOf(p.clip).imageCheck = worstCheckOf(p.n);
              }
              toCheck = redoPlates.map((x) => x.plate).filter((p) => !notRedone.has(p.name));
            }
            for (const p of plates) {
              const dataUrl = plateData.get(p.name);
              const st = stateOf(p.clip);
              if (!dataUrl) {
                st.image = 'error';
                st.note = `Flow no entregó la Placa ${p.plate} (${p.name}). ${lostPlates.get(p.name)?.why || ''}`.trim();
                continue;
              }
              try {
                const slug = slugFor({ imagePrompt: p.prompt });
                const saved = await saveChecked('05_Clips_Video', `${pad(p.n)}_Placa${p.plate}_Flow_${slug}`, dataUrl, 'image');
                say(job, `🖼️ Clip ${p.n} (portal): Placa ${p.plate} guardada en 05_Clips_Video (${saved.fileName}).`);
              } catch (e: any) {
                st.image = 'error';
                st.note = `No se pudo guardar la Placa ${p.plate}: ${String(e?.message || e).slice(0, 180)}`;
              }
            }
            for (const [n, note] of Array.from(plateNotes)) {
              const st = job.clips[String(n)];
              if (st && st.image !== 'error') st.note = noteWithSheet(st, note);
            }
            saveJob(job);
          }

          // The scene's clip, from its two plates
          for (const c of group) {
            if (stopNow()) return;
            const n = Number(c.clipNumber);
            if (withoutPrompt.has(n)) continue;
            const st = stateOf(c);
            const files = listDir(clipsDir);
            const fileA = portalPlateFileOf(files, n, 'A');
            const fileB = portalPlateFileOf(files, n, 'B');
            if (!fileA || !fileB) {
              if (st.image !== 'error') {
                st.image = 'error';
                st.note = `Falta la Placa ${!fileA ? 'A' : 'B'} en 05_Clips_Video.`;
              }
              say(job, `⚠️ Clip ${n} (portal): ${st.note}`);
              saveJob(job);
              continue;
            }
            const keptNote = st.image === 'error' ? '' : st.note || '';
            st.image = 'done';
            st.imageFile = fileA;
            st.video = 'working';
            st.videoAttempts += 1;
            job.current = { kind: 'video', clip: n, since: Date.now() };
            say(job, `🌀 Clip ${n} (portal${portalTypeOf(c) ? ` ${portalTypeOf(c)}` : ''}): montando el paso de la Placa A a la Placa B en esta Mac (sin video de Flow)…`);
            // Made in the job's own folder and saved as Flow's clips are (atomic, under the clip's lock, with its final
            // name): the clips folder never has half a file, not even if the server stops in the middle
            const slug = slugFor({ imagePrompt: portalPlatesOf(c).a });
            const tmpClip = path.join(flowTmpDir, `${pad(n)}_Portal_Local_${slug}.mp4`);
            try {
              const made = await renderPortalClip(
                deps.ffmpegPath(),
                {
                  plateA: path.join(clipsDir, fileA),
                  plateB: path.join(clipsDir, fileB),
                  out: tmpClip,
                  portalType: portalTypeOf(c),
                  durationSec: clipSeconds(c, fallbackSec),
                  aspect: flowAspect,
                },
                { shouldStop: stopNow }
              );
              if (made.stopped) {
                // «Parar» during the montage: the scene stays to be made, without an error
                st.video = 'pending';
                saveJob(job);
                return;
              }
              if (!made.ok) throw new Error(made.error || 'ffmpeg no terminó');
              const dataUrl = `data:video/mp4;base64,${fs.readFileSync(tmpClip).toString('base64')}`;
              const saved = await saveChecked('05_Clips_Video', `${pad(n)}_Portal_Local_${slug}`, dataUrl, 'video');
              st.video = 'done';
              st.videoFile = saved.fileName;
              st.replaceVideo = undefined;
              st.review = undefined; // a verdict on the video the scene had before it was a portal says nothing of this one
              st.note = keptNote;
              st.updatedAt = Date.now();
              try {
                deps.linkClipVideo?.(job.docId, root, n, saved.fileName);
              } catch (e) {
                console.warn('[GeminiProd] No se pudo enlazar el clip del portal', n, e);
              }
              const how =
                made.info?.opening === 'óvalo central'
                  ? ' No se vio un hueco claro en la Placa A: el paso se abre en un óvalo suave en el centro.'
                  : made.info?.opening === 'marco encontrado' && Number(made.info.contrast) < 80
                  ? ' El marco de la Placa A no se veía del todo claro: conviene mirar el clip.'
                  : '';
              say(job, `✅ Clip ${n} (portal): montado en 05_Clips_Video (${saved.fileName}).${how}`);
            } catch (e: any) {
              st.video = 'error';
              st.note = `No se pudo montar el portal: ${String(e?.message || e).slice(0, 200)}`;
              say(job, `⚠️ Clip ${n} (portal): ${st.note}`);
            } finally {
              fs.rmSync(tmpClip, { force: true });
            }
            saveJob(job);
          }
        }

        // ---- Scenes between a starting and an ending picture: the camera turns (12/24/2026) ----
        // Last of all and in a step of their own (server/turnScenes.ts), so nothing that goes wrong with them holds the
        // rest, and a documentary without any sends exactly the same orders as before.
        const pendingPairs = pairClips.filter((c: any) => !clipIsFinished(c, stateOf(c)));
        if (pendingPairs.length && !stopNow()) {
          // the year of a scene that does not say its own: the one its documentary speaks of the most
          const docYear = yearSaidMost([doc.topic, ...(doc.clips || []).map((c: any) => c.imagePrompt)]);
          await runPairScenes({
            aspect: flowAspect,
            clips: pendingPairs,
            driver,
            stateOf,
            secondsOf: (c) => clipSeconds(c, fallbackSec),
            cleanPrompt: cleanFlowPrompt,
            sheetsOf,
            sheetFiles: async (sheets) => (imageChecksOff() ? [] : sheetsToReview(sheets)),
            projectUrl: () => job.flowProjectUrl,
            keepUrls: (r) => {
              if (r.projectUrl) job.flowProjectUrl = r.projectUrl;
              if (r.chatUrl) job.flowChatUrl = r.chatUrl;
            },
            stopNow,
            block: (reason) => {
              halted = true;
              job.phase = 'error';
              job.lastError = reason;
              say(job, `⚠️ ${reason}`);
            },
            say: (line) => say(job, line),
            save: () => saveJob(job),
            working: (kind, n) => {
              job.current = { kind, clip: n, since: Date.now() };
            },
            downloadDir: flowDlDir,
            tempDir: flowTmpDir,
            pictureFile: async (name, stem) => {
              const dataUrl = await driver.fetchMediaImageDataUrl(name, job.flowProjectUrl);
              return dataUrl ? writeTempImageFromDataUrl(dataUrl, stem) : '';
            },
            reviews: Boolean(opts.review),
            look: async (what, _n, prompt, files) => {
              if (what === 'pictures' && imageChecksOff()) return null;
              const t0 = Date.now();
              const rev = await orderWithPatience('REVIEW', prompt, files, what === 'clip' ? REVIEW_TIMEOUT_MS : IMAGE_REVIEW_TIMEOUT_MS);
              if (stopNow()) return 'stop';
              if (!rev.ok || !rev.text) return giveUpOnLimit(rev) ? 'stop' : null;
              if (what === 'clip') return parseReview(rev.text);
              const ms = Date.now() - t0;
              stats.ms += ms;
              return { ...parseImageReview(rev.text), ...picturesAnswer(rev.text), ms };
            },
            countLook: (look, again, gaveUp) => {
              stats.checked += 1;
              if (look.verdict === 'bad') stats.rejected += 1;
              if (again) stats.remade += 1;
              if (gaveUp) stats.gaveUp += 1;
            },
            frames: (file, n) => reviewFrames(deps.ffmpegPath(), file, path.join(dir, 'fotogramas', safeDocKey, `clip_${n}`)),
            closeUps: async (file, stem, o) => (closeLookIsOn() ? enlargedPieces(deps.ffmpegPath(), file, flowTmpDir, stem, o, run) : { far: [], feet: [] }),
            closeQuestion: () => closeLookQuestion(dir),
            yearOf: (c) => yearSaidMost([c.imagePrompt, c.endImagePrompt, c.videoPrompt]) || docYear,
            clipOnDisk: (c) => {
              const st = stateOf(c);
              if (st.replaceVideo || st.review || !st.videoFile) return '';
              const file = path.join(clipsDir, st.videoFile);
              try {
                return fs.statSync(file).size > 50_000 ? file : '';
              } catch {
                return '';
              }
            },
            replaced: (c) => {
              const old = stateOf(c).replaceVideo;
              return old ? path.join(clipsDir, old.file) : '';
            },
            saveClip: async (c, file) => {
              const n = Number(c.clipNumber);
              const dataUrl = `data:video/mp4;base64,${fs.readFileSync(file).toString('base64')}`;
              const saved = await saveChecked('05_Clips_Video', `${pad(n)}_Clip_Flow_1080p_${slugFor(c)}`, dataUrl, 'video');
              try {
                deps.linkClipVideo?.(job.docId, root, n, saved.fileName);
              } catch (e) {
                console.warn('[GeminiProd] No se pudo enlazar el clip del giro', n, e);
              }
              return path.join(clipsDir, saved.fileName);
            },
            reject: (c, file) => {
              const marker = replaceMarkerFor(clipsDir, path.basename(file));
              keepCopyOut(file, rejectDir);
              if (marker) stateOf(c).replaceVideo = marker;
            },
            join: (o) => joinFullTurn(deps.ffmpegPath(), o, { shouldStop: stopNow }),
            turned: (file, degrees, person) => measureTurn(deps.ffmpegPath(), file, degrees, { shouldStop: stopNow, person }),
            sameGround: (first, last) => measureGrounds(deps.ffmpegPath(), first, last, { shouldStop: stopNow }),
            closer: (first, last) => measureCloser(deps.ffmpegPath(), first, last, { shouldStop: stopNow }),
            maxPictureLooks: MAX_IMAGE_CHECKS,
            maxVideoTries: MAX_VIDEO_ATTEMPTS,
          });
        }
        return;
      } finally {
        finishPreAnimateQueue();
        driver.close();
        flowLaneClaim.release?.();
        sheetFiles.cleanupOwnedTempFiles();
      }
    }

    // ---- Etapa 4: reference images ----
    // `only`: the sheets that a run of clips finds missing
    const makeRefs = async (only?: string[]): Promise<void> => {
      job.phase = 'refs';
      const refs: any[] = Array.isArray(doc.references) ? doc.references : [];
      for (const ref of refs) {
        if (stopNow()) return;
        const rawTag = String(ref?.tag || '').trim();
        const prompt = cleanFlowPrompt(String(ref?.prompt || ''));
        if (!rawTag || prompt.length < 20) continue;
        const tagKey = `@${rawTag.replace(/^@+/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_')}`;
        if (only && !only.includes(tagKey)) continue;
        const st: RefJobState = job.refs[tagKey] || { tag: tagKey, status: 'pending', updatedAt: Date.now() };
        job.refs[tagKey] = st;
        const existing = referenceFileOf(listDir(refsDir), tagKey);
        if (existing) {
          st.status = 'done';
          st.file = existing;
          if (refCacheOn()) {
            await persistFileRefToCache({
              storeRoot: refCacheRoot,
              docId: job.docId,
              tag: tagKey,
              category: String(ref?.category || ''),
              source: job.engine === 'VIDS' ? 'vids' : 'gemini',
              sourcePath: path.join(refsDir, existing),
              ffmpegBin: deps.ffmpegPath(),
            });
          }
          continue;
        }
        st.status = 'working';
        job.current = { kind: 'ref', tag: tagKey, since: Date.now() };
        say(job, `🖼️ Referencia ${tagKey}: Gemini está creando la imagen…`);
        const out = await orderWithPatience('IMAGE', referencePromptFor(ref, prompt), [], IMAGE_TIMEOUT_MS);
        if (stopNow()) return;
        if (!out.ok || !out.dataUrl) {
          if (giveUpOnLimit(out)) return;
          st.status = 'error';
          st.note = String(out.error || 'Gemini no devolvió la imagen.').slice(0, 300);
          say(job, `⚠️ Referencia ${tagKey}: ${st.note}`);
          continue;
        }
        try {
          const saved = await saveChecked('04_Referencias', tagKey, out.dataUrl, 'image');
          st.status = 'done';
          st.file = saved.fileName;
          st.updatedAt = Date.now();
          if (refCacheOn()) {
            const cached = await persistFileRefToCache({
              storeRoot: refCacheRoot,
              docId: job.docId,
              tag: tagKey,
              category: String(ref?.category || ''),
              source: job.engine === 'VIDS' ? 'vids' : 'gemini',
              sourcePath: saved.savedPath || path.join(refsDir, saved.fileName),
              ffmpegBin: deps.ffmpegPath(),
            });
            if (!cached.ok && cached.error && !cached.skippedManual) say(job, `⚠️ ref-cache (${tagKey}): ${cached.error}`);
          }
          say(job, `✅ Referencia ${tagKey} guardada.`);
        } catch (e: any) {
          st.status = 'error';
          st.note = `No se pudo guardar: ${String(e?.message || e).slice(0, 200)}`;
          say(job, `⚠️ Referencia ${tagKey}: ${st.note}`);
        }
      }
    };
    if (opts.scope !== 'clips') await makeRefs();
    if (stopNow() || opts.scope === 'refs') return;

    // ---- Etapa 6: initial images, clips and their review ----
    job.phase = 'clips';
    const fallbackSec = String(doc.clipDurationMode || '') === '8_SEGUNDOS' ? 8 : 10;
    const eligibleAll: any[] = (Array.isArray(doc.clips) ? doc.clips : [])
      .filter((c: any) => Number(c?.clipNumber) > 0)
      .sort((a: any, b: any) => Number(a.clipNumber) - Number(b.clipNumber))
      .filter((c: any) => {
        const n = Number(c.clipNumber);
        if (opts.fromClip && n < opts.fromClip) return false;
        if (opts.onlyClips && opts.onlyClips.length && !opts.onlyClips.includes(n)) return false;
        // a real archive picture in use is never replaced; a row without a picture prompt cannot be made
        if (c.brollOrigin === 'archive' && c.archiveStatus === 'found') return false;
        return cleanFlowPrompt(c.imagePrompt).length > 20;
      });
    // CINEMA_DIRECTION_V2 (12/23/2026): a «portal» scene is two still plates and never a video. This engine would
    // animate plate A as if it were an initial image, so it leaves those scenes alone and says so.
    const portalSkipped: any[] = eligibleAll.filter((c: any) => isPortalClip(c));
    // Nor the camera turns (12/24/2026): this engine only takes the starting picture, and a turn also needs the ending one
    const turnsSkipped: any[] = eligibleAll.filter((c: any) => cameraTurnOf(c) || turnWithoutEnding(doc, c));
    const eligible: any[] = eligibleAll.filter((c: any) => !isPortalClip(c) && !turnsSkipped.includes(c));
    if (turnsSkipped.length) {
      say(
        job,
        `🎥 ${turnsSkipped.length} giro(s) de cámara (clips ${turnsSkipped.map((c) => Number(c.clipNumber)).join(', ')}) no se producen con este motor, que solo usa la imagen inicial: usa «Flow (automático)».`
      );
    }
    if (portalSkipped.length) {
      say(
        job,
        `🌀 ${portalSkipped.length} escena(s) portal (clips ${portalSkipped.map((c) => Number(c.clipNumber)).join(', ')}) no se producen con este motor: usa «Flow (automático)» o hazlas a mano (dos placas, sin video).`
      );
    }
    const stateOf = (clip: any): ClipJobState => {
      const n = Number(clip.clipNumber);
      const st: ClipJobState = job.clips[String(n)] || {
        n,
        image: 'pending',
        video: 'pending',
        imageAttempts: 0,
        videoAttempts: 0,
        updatedAt: Date.now(),
      };
      job.clips[String(n)] = st;
      return st;
    };
    const picturesOf = (n: number) => listDir(clipsDir).filter((f) => new RegExp(`^0*${n}_Imagen_Inicial_`, 'i').test(f));
    // A clip whose video is there (from Flow, or made earlier) is finished, unless this job made it and its
    // review is still owed
    const clipIsFinished = (clip: any, st: ClipJobState) => {
      const v = clipVideoOf(listDir(clipsDir), Number(clip.clipNumber));
      if (!v) return false;
      if (isPendingReplace(st.replaceVideo, clipsDir, v)) return false;
      if (st.videoFile === v && opts.review && !st.review && !clip.isStaticBroll) return false;
      if (st.video !== 'done') {
        st.video = 'done';
        st.videoFile = v;
        if (initialImageOf(listDir(clipsDir), Number(clip.clipNumber))) st.image = 'done';
      }
      return true;
    };

    // As in Flow: the sheets of the characters nobody has seen yet are made first, and the clips that go without theirs are said
    const withPeople = eligible.filter((c) => tagsOf(c).length && !clipIsFinished(c, stateOf(c)));
    if (withPeople.length) {
      const inFolder = () => {
        const files = listDir(refsDir);
        return new Set(
          withPeople.flatMap(tagsOf).filter((tag) => {
            if (refCacheOn()) {
              return resolveRefFile({ storeRoot: refCacheRoot, docId: job.docId, tag, docFolder: root, preferCache: false }).ok;
            }
            return Boolean(referenceFileOf(files, tag));
          })
        );
      };
      const there = inFolder();
      const known = seenInClips();
      const toMake = Array.from(new Set(withPeople.flatMap(tagsOf))).filter((tag) => !there.has(tag) && !known.has(tag));
      if (toMake.length) {
        say(job, `👤 Faltan las fichas de ${toMake.map(humanName).join(', ')}, que todavía no salen en ningún clip: se crean antes…`);
        await makeRefs(toMake);
        if (stopNow()) return;
        job.phase = 'clips';
      }
      saySheets('la carpeta', withPeople, inFolder());
    }

    // The initial image of a clip (one retry after a failure, and as in Flow a last one without the sheets of its characters);
    // replaceAny: the review found the fault in it
    const makeImage = async (clip: any, st: ClipJobState, replaceAny = false): Promise<'ok' | 'stop' | 'fail'> => {
      const n = Number(clip.clipNumber);
      const slug = slugFor(clip);
      for (let round = 0; round < 3; round++) {
        const bare = round === 2;
        if (bare && !refAttachments('', refsDir, peopleOf(clip), [], { docId: job.docId, docFolder: root }).length) break;
        if (round > 0) await pause(30_000);
        if (stopNow()) return 'stop';
        if (bare) say(job, `🔁 Clip ${n}: su imagen no sale con la ficha del personaje; se pide sin ella…`);
        const attached = refAttachments(clip.imagePrompt, refsDir, bare ? [] : peopleOf(clip), bare ? peopleOf(clip) : [], { docId: job.docId, docFolder: root }).slice(0, 8);
        st.image = 'working';
        st.imageAttempts += 1;
        say(
          job,
          `🖼️ Clip ${n}: Gemini está creando la imagen inicial (intento ${st.imageAttempts}${attached.length ? `, con ${attached.length} referencia(s)` : ''})…`
        );
        const out = await orderWithPatience('IMAGE', imagePromptFor(clip, attached), attached.map((a) => a.file), IMAGE_TIMEOUT_MS);
        if (stopNow()) return 'stop';
        if (!out.ok || !out.dataUrl) {
          if (giveUpOnLimit(out)) return 'stop';
          st.image = 'error';
          st.note = String(out.error || 'Gemini no devolvió la imagen.').slice(0, 300);
          say(job, `⚠️ Clip ${n}: ${st.note}`);
          continue;
        }
        let savedName = '';
        try {
          // saved first; only then the clip's other pictures leave (ours go, a Flow one only when it had the fault)
          savedName = (await saveChecked('05_Clips_Video', `${pad(n)}_Imagen_Inicial_Gemini_${slug}`, out.dataUrl, 'image')).fileName;
        } catch (e: any) {
          st.image = 'error';
          st.note = `No se pudo guardar la imagen: ${String(e?.message || e).slice(0, 200)}`;
          say(job, `⚠️ Clip ${n}: ${st.note}`);
          continue;
        }
        for (const f of picturesOf(n)) {
          if (f === savedName) continue;
          if (/_Imagen_Inicial_Gemini_/i.test(f)) {
            try {
              fs.unlinkSync(path.join(clipsDir, f));
            } catch {}
          } else if (replaceAny) moveOut(path.join(clipsDir, f), rejectDir);
        }
        st.image = 'done';
        st.imageFile = savedName;
        st.preAnimateCheck = undefined;
        st.noSheet = bare || undefined; // (a mark of Flow was for another picture)
        st.note = noteWithSheet(st);
        st.updatedAt = Date.now();
        say(job, `✅ Clip ${n}: imagen inicial guardada.`);
        return 'ok';
      }
      return 'fail';
    };

    // The check of the initial image before its video (12/18/2026; Video 35, clip 92: the picture had a bailer the
    // prompt forbids and three videos were made from it before the video review blamed it). Gemini checks the picture
    // against a short list taken from its prompts; a ❌ picture is made again, two pictures at most per clip and run;
    // the second one still ❌ goes on to its video, marked ⚠️ for the user. Never twice for the same picture.
    // Runs with «Revisar cada clip»; in the pictures' worker, ahead of the video being made, and again before a video
    // when its picture changed.
    const imageCheckOn = Boolean(opts.review);
    const stats = (job.imageCheckStats = job.imageCheckStats || { checked: 0, rejected: 0, remade: 0, gaveUp: 0, ms: 0, waitMs: 0 });
    // pictures whose check could not be made (Gemini failed twice) in this run: not asked again until «Retomar»
    const uncheckable = new Set<string>();
    // `onPath`: called by the videos' worker (a B-Roll, or a picture that changed after the pictures' worker saw it),
    // so the time is on the clip's critical path and the panel shows it as what is being done now
    const checkImage = async (clip: any, st: ClipJobState, onPath = false): Promise<'ok' | 'stop'> => {
      if (!imageCheckOn || imageChecksOff()) return 'ok';
      const n = Number(clip.clipNumber);
      let remakes = 0;
      for (;;) {
        if (stopNow()) return 'stop';
        const imageFile = initialImageOf(listDir(clipsDir), n);
        if (!imageFile) return 'ok';
        const imagePath = path.join(clipsDir, imageFile);
        const hash = fileHash(imagePath);
        if (!hash || uncheckable.has(hash)) return 'ok';
        const known = st.imageCheck && st.imageCheck.hash && st.imageCheck.hash === hash ? st.imageCheck : undefined;
        let check: ImageCheck;
        if (known) {
          // this very picture was checked already: it passed, or it is the one the user has to decide on
          if (known.verdict !== 'bad' || known.gaveUp) return 'ok';
          // checked ❌ in a run that stopped before it was made again
          st.imageChecks = Math.max(st.imageChecks || 0, 1);
          check = known;
        } else {
          // the cap holds whatever picture turns up (never a third check in a run)
          if ((st.imageChecks || 0) >= MAX_IMAGE_CHECKS) return 'ok';
          st.imageChecks = (st.imageChecks || 0) + 1;
          const refs = refAttachments(clip.imagePrompt, refsDir, st.noSheet ? [] : peopleOf(clip), st.noSheet ? peopleOf(clip) : [], { docId: job.docId, docFolder: root }).slice(0, 4);
          const prompt = imageReviewPrompt({
            what: `el primer fotograma de un clip de ${clipSeconds(clip, fallbackSec)} segundos de un documental histórico`,
            imagePrompt: clip.imagePrompt || '',
            videoPrompt: clip.isStaticBroll ? '' : clip.videoPrompt || '',
            refNames: refs.map((a) => a.who || humanName(a.tag)),
            people: refs.some((a) => a.who),
          });
          const files = [imagePath, ...refs.map((a) => a.file)];
          if (onPath) job.current = { kind: 'review', clip: n, since: Date.now() };
          say(job, `🔎 Clip ${n}: Gemini revisa la imagen inicial antes del video (imagen ${st.imageChecks} de ${MAX_IMAGE_CHECKS})…`);
          const t0 = Date.now();
          let rev = await orderWithPatience('REVIEW', prompt, files, IMAGE_REVIEW_TIMEOUT_MS);
          if (!rev.ok && !stopNow() && !isLimit(rev)) {
            await pause(30_000);
            if (!stopNow()) rev = await orderWithPatience('REVIEW', prompt, files, IMAGE_REVIEW_TIMEOUT_MS);
          }
          const ms = Date.now() - t0;
          if (onPath) stats.waitMs += ms;
          if (stopNow() || !rev.ok || !rev.text) {
            // a check that was not made does not use up one of the clip's two
            st.imageChecks = Math.max(0, (st.imageChecks || 1) - 1);
            if (stopNow()) return 'stop';
            if (giveUpOnLimit(rev)) return 'stop';
            // and never holds the clip back (the video review still sees the picture); asked again on «Retomar»
            uncheckable.add(hash);
            st.imageCheck = {
              verdict: 'warn',
              summary: `no se pudo revisar la imagen (${String(rev.error || 'sin respuesta').slice(0, 160)})`,
              file: imageFile,
              hash: '',
              at: Date.now(),
              ms,
            };
            say(job, `⚠️ Clip ${n}: no se pudo revisar la imagen inicial (${String(rev.error || 'sin respuesta').slice(0, 120)}); se sigue con el video.`);
            saveJob(job);
            return 'ok';
          }
          check = { ...parseImageReview(rev.text), file: imageFile, hash, at: Date.now(), ms };
          st.imageCheck = check;
          stats.checked += 1;
          stats.ms += ms;
          const icon = check.verdict === 'ok' ? '✅' : check.verdict === 'warn' ? '⚠️' : '❌';
          say(job, `${icon} Clip ${n} · imagen inicial: ${check.summary.slice(0, 220)} (${Math.round(ms / 1000)} s)`);
          if (check.verdict !== 'bad') return 'ok';
          stats.rejected += 1;
        }
        // two pictures checked (or a remake that brought back the very same picture): on to the video, for the user
        if ((st.imageChecks || 0) >= MAX_IMAGE_CHECKS || remakes >= MAX_IMAGE_CHECKS - 1) {
          check.gaveUp = true;
          stats.gaveUp += 1;
          say(
            job,
            `⚠️ Clip ${n}: la imagen inicial sigue mal tras ${MAX_IMAGE_CHECKS} imágenes («${check.summary.slice(0, 160)}»); se hace el video igual y el clip queda marcado para que decidas.`
          );
          saveJob(job);
          return 'ok';
        }
        // made again (the rejected one is kept apart for comparing); the new one is checked in the next turn
        keepCopyOut(imagePath, rejectDir);
        say(job, `🔁 Clip ${n}: la imagen inicial no sirve; se rehace antes de crear el video.`);
        remakes += 1;
        stats.remade += 1;
        const r = await makeImage(clip, st, true);
        if (r === 'stop') return 'stop';
        if (r === 'fail') {
          // no new picture: the clip goes on with the one it has (still there), marked for the user
          check.gaveUp = true;
          stats.gaveUp += 1;
          st.image = 'done';
          st.imageFile = imageFile;
          say(job, `⚠️ Clip ${n}: no se pudo rehacer la imagen inicial; se sigue con la que había y el clip queda marcado para que decidas.`);
          saveJob(job);
          return 'ok';
        }
      }
    };

    // ---- worker 1: the pictures, up to 3 clips ahead of the videos (Gemini makes pictures in another tab while
    // a video is being made) ----
    let videoIndex = 0;
    let imagesDoneUpTo = -1;
    let imageWorkerOver = false;
    // the clip whose picture the pictures' worker is checking now (-1: none): the videos' wait for it is the check's cost
    let checkingIndex = -1;
    const imageWorker = async () => {
      try {
        for (let i = 0; i < eligible.length; i++) {
          while (!stopNow() && i - videoIndex > 3) await new Promise((r) => setTimeout(r, 1500));
          if (stopNow()) return;
          const clip = eligible[i];
          const st = stateOf(clip);
          if (!clipIsFinished(clip, st)) {
            const n = Number(clip.clipNumber);
            if (!initialImageOf(listDir(clipsDir), n)) {
              const r = await makeImage(clip, st);
              if (r === 'stop') return;
            } else if (st.image !== 'done') {
              st.image = 'done';
              st.imageFile = initialImageOf(listDir(clipsDir), n);
            }
            // checked here, ahead of the video being made (12/18/2026)
            checkingIndex = i;
            const checked = await checkImage(clip, st);
            checkingIndex = -1;
            if (checked === 'stop') return;
            if (imageCheckOn && !imageChecksOff() && !clip.isStaticBroll && (st.videoAttempts || 0) < MAX_VIDEO_ATTEMPTS) {
              const prevPendingEarlier =
                n > 1 &&
                eligible.slice(0, i).some((prevC) => Number(prevC?.clipNumber) === n - 1 && !clipVideoOf(listDir(clipsDir), n - 1));
              if (!prevPendingEarlier) {
                launchPreAnimateCheck(clip, st);
              }
            }
            saveJob(job);
          }
          imagesDoneUpTo = i;
        }
      } finally {
        imageWorkerOver = true;
      }
    };

    // ---- worker 2: the clips in order (B-Roll, video, review, remakes) ----
    const videoWorker = async () => {
      for (let i = 0; i < eligible.length; i++) {
        videoIndex = i;
        const clip = eligible[i];
        const n = Number(clip.clipNumber);
        const st = stateOf(clip);
        // its picture first (made, and checked, by the other worker)
        while (!stopNow() && imagesDoneUpTo < i && !imageWorkerOver) {
          const t = Date.now();
          await new Promise((r) => setTimeout(r, 1500));
          if (imageCheckOn && checkingIndex === i) stats.waitMs += Date.now() - t;
        }
        if (stopNow()) return;
        if (clipIsFinished(clip, st)) continue;
        let imageFile = initialImageOf(listDir(clipsDir), n);
        if (!imageFile) continue; // the picture failed: the clip waits for «Retomar» or «Rehacer»

        if (clip.isStaticBroll) {
          // a B-Roll is its picture: checked like every other one (nothing again when the pictures' worker did it)
          if ((await checkImage(clip, st, true)) === 'stop') return;
          imageFile = initialImageOf(listDir(clipsDir), n);
          if (!imageFile) continue;
          job.current = { kind: 'broll', clip: n, since: Date.now() };
          say(job, `🎞️ Clip ${n}: B-Roll con movimiento de cámara a partir de la imagen…`);
          try {
            const r = await fetch(`http://127.0.0.1:${deps.port}/api/flow/accept-initial-image-as-broll`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                docId: job.docId,
                folderPath: root,
                docTitle: `${doc.title || ''}`,
                clipNumber: n,
                motion: clip.brollCameraMotion || '',
                durationSec: clipSeconds(clip, fallbackSec),
                imagePrompt: clip.imagePrompt || '',
                videoPrompt: clip.videoPrompt || '',
                narrationSegment: clip.narrationSegment || '',
              }),
            });
            const j: any = await r.json().catch(() => ({}));
            if (!r.ok || !j?.ok) throw new Error(j?.error || `HTTP ${r.status}`);
            st.video = 'done';
            st.videoFile = clipVideoOf(listDir(clipsDir), n);
            say(job, `✅ Clip ${n}: B-Roll listo.`);
          } catch (e: any) {
            st.video = 'error';
            st.note = `B-Roll: ${String(e?.message || e).slice(0, 200)}`;
            say(job, `⚠️ Clip ${n}: ${st.note}`);
          }
          saveJob(job);
          continue;
        }

        let finished = false;
        const triedFreeLanes = new Set<VideoLane>();
        let geminiGenericRetries = 0;
        let overrideFreeLane: VideoLane | null = null;
        while (!finished) {
          if (stopNow()) return;
          imageFile = initialImageOf(listDir(clipsDir), n);
          let videoFile = clipVideoOf(listDir(clipsDir), n);
          // the old video stays in the folder until the new one is saved (12/17/2026)
          if (videoFile && isPendingReplace(st.replaceVideo, clipsDir, videoFile)) videoFile = '';
          if (!videoFile) {
            if (!imageFile) {
              const r = await makeImage(clip, st);
              if (r === 'stop') return;
              imageFile = initialImageOf(listDir(clipsDir), n);
              if (r === 'fail' || !imageFile) break;
            }
            // the picture checked before its video (nothing again when this picture was checked already)
            if ((await checkImage(clip, st, true)) === 'stop') return;
            imageFile = initialImageOf(listDir(clipsDir), n);
            if (!imageFile) break;
            if (st.videoAttempts >= MAX_VIDEO_ATTEMPTS) {
              st.note = `Sin video bueno tras ${st.videoAttempts} intentos: revísalo a mano o pulsa «Rehacer».`;
              say(job, `⚠️ Clip ${n}: ${st.note}`);
              break;
            }
            if (imageCheckOn && !imageChecksOff()) launchPreAnimateCheck(clip, st);
            const imagePath = path.join(clipsDir, imageFile);
            const isPeopleClip =
              peopleOf(clip).length > 0 ||
              decideClipVideoRoute({
                clip,
                docFlowVideoEngine: doc.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER',
                references: doc.references,
              }).isPeopleClip;
            const useThreeLaneLive = Boolean(deps.threeLaneBridge?.isEnabledForDoc(job.docId, String(doc.title || '')));
            // Skeptic #5: if reparto-vias-activo was turned OFF mid-run, immediately invalidate any pending failover lane.
            if (!useThreeLaneLive && overrideFreeLane) {
              overrideFreeLane = null;
              say(job, `ℹ️ Clip ${n}: interruptor de reparto apagado; se anula el salto de vía alternativa.`);
            }
            // Skeptic #2: resolve actual reference attachments & final prompt before fingerprinting.
            const beforeClipPrompt = docClips.find((c) => Number(c?.clipNumber) === n - 1)?.imagePrompt;
            const namedRefs = refAttachments(
              clip.imagePrompt,
              refsDir,
              st.noSheet ? [] : [...peopleOf(clip), ...sheetsInText(clip.videoPrompt, allSheets, { previous: beforeClipPrompt })],
              st.noSheet ? peopleOf(clip) : [],
              { docId: job.docId, docFolder: root }
            );
            const docPeopleTags = (Array.isArray(doc.references) ? doc.references : [])
              .filter((r: any) => r?.category === 'persona')
              .map((r: any) => ({ tag: `@${String(r.tag || '').trim().replace(/^@+/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_')}` }));
            const attachedRefs = [...namedRefs, ...refsNamedInText(clip.videoPrompt || '', refsDir, [...namedRefs, ...docPeopleTags])].slice(0, 3);
            const finalVidsPrompt = vidsPromptFor(clip, fallbackSec);
            const finalGeminiPrompt = videoPromptFor(clip, attachedRefs);

            let startFrameHashForBridge = '';
            let referenceHashesForBridge: Array<{ role: string; hash: string }> = [];
            if (useThreeLaneLive) {
              try {
                startFrameHashForBridge = crypto.createHash('sha256').update(fs.readFileSync(imagePath)).digest('hex').slice(0, 24);
              } catch {}
              referenceHashesForBridge = attachedRefs.map((a, idx) => {
                let h = '';
                try {
                  h = crypto.createHash('sha256').update(fs.readFileSync(a.file)).digest('hex').slice(0, 24);
                } catch {
                  h = `missing:${path.basename(a.file)}`;
                }
                return { role: `${idx}:${a.tag || path.basename(a.file)}`, hash: h };
              });
              referenceHashesForBridge.push({ role: 'durationSec', hash: String(fallbackSec) });
            }
            // Skeptic R2 #1: check for an already-downloaded recoverable MP4 BEFORE any Vids-quota short-circuit!
            const hasRecoverableSaved = Boolean(
              useThreeLaneLive &&
                deps.threeLaneBridge?.hasRecoverableSavedOrder?.({
                  docId: job.docId,
                  docTitle: String(doc.title || ''),
                  clipNumber: n,
                  prompt: String(clip.videoPrompt || clip.imagePrompt || ''),
                  imagePrompt: String(clip.imagePrompt || ''),
                  startFrameHash: startFrameHashForBridge,
                  referenceHashes: referenceHashesForBridge,
                  isPeopleClip,
                })
            );

            // Skeptic R2 #2: people clips under three-lane NEVER silently fall into Gemini or Flow when Vids is paused/quota-exhausted.
            const vidsQuotaNow = Boolean(useThreeLaneLive && deps.threeLaneBridge?.isVidsQuotaExhausted?.());
            if (!hasRecoverableSaved && useThreeLaneLive && isPeopleClip && job.engine === 'VIDS' && (vidsOff || vidsQuotaNow)) {
              st.video = 'error';
              st.note = vidsQuotaNow
                ? 'Cuota mensual de Google Vids agotada; este clip tiene personas y no se envía a Vids ni cambia la regla de intentos con personas.'
                : 'Google Vids está pausado por límite o fallos previos; este clip tiene personas y no se envía automáticamente a Gemini.';
              say(job, `⚠️ Clip ${n}: ${st.note}`);
              break;
            }
            const isFlowFailoverAvailable = () =>
              Boolean(deps.runFlowLowerPriorityDocClip) || Boolean(flowCdpCache.ready);
            // If Vids quota is already known exhausted before sending a non-people clip (and no downloaded MP4 is waiting to recover), jump immediately to Flow Lower Priority (0 cr) or Gemini without a wasted Vids pre-generate failure.
            if (!hasRecoverableSaved && useThreeLaneLive && !isPeopleClip && !overrideFreeLane && job.engine === 'VIDS' && vidsQuotaNow) {
              const preJump = deps.threeLaneBridge!.chooseLiveFailover({
                docId: job.docId,
                docTitle: String(doc.title || ''),
                clipNumber: n,
                currentLane: 'vids',
                isPeopleClip: false,
                rateLimited: true,
                geminiRetriesUsed: geminiGenericRetries,
                triedLanes: triedFreeLanes,
                vidsBusy: true,
                geminiBusy: Boolean(geminiMediaOwner),
                flowAvailable: isFlowFailoverAvailable(),
                flowBusy: Boolean(deps.externalFlowBusyReason?.()),
                flowLowerPriority0CrConfirmed: isFlowFailoverAvailable(),
                reason: 'Cuota mensual de Google Vids agotada',
              });
              if (preJump.action === 'failover') {
                vidsOff = true;
                triedFreeLanes.add('vids');
                overrideFreeLane = preJump.lane;
                say(job, `🔀 Clip ${n}: ${preJump.reason}`);
              } else {
                vidsOff = true;
                st.video = 'error';
                st.note = preJump.reason;
                say(job, `⚠️ Clip ${n}: ${st.note}`);
                break;
              }
            }
            const activeLane: VideoLane = overrideFreeLane
              ? overrideFreeLane
              : job.engine === 'VIDS' && !vidsOff
                ? 'vids'
                : 'gemini';
            const useVids = activeLane === 'vids';
            const useFlow = activeLane === 'flow';

            let out: OrderOutcome = { ok: false, error: '' };
            let liveOrderId = '';
            let recoveredOrderId = '';
            let recoveredSha256 = '';
            let recoveredLane: VideoLane | '' = '';
            let vidsLaneClaim: { release: () => void } | null = null;
            let flowLaneClaim: { release?: () => void } | null = null;
            st.video = 'working';
            st.videoAttempts += 1;
            job.current = { kind: 'video', clip: n, since: Date.now() };
            try {
              // Skeptic #3: acquire Vids or Flow lane BEFORE recording a 'sent' journal entry so busy waits never leave orphan 'sent' records.
              if (useVids) {
                const lane = tryAcquireVidsLane(`vids-engine:${job.docId}:${n}`, { isAlive: () => activeDocId === job.docId });
                if (!lane.ok) {
                  st.videoAttempts -= 1;
                  st.video = 'pending';
                  st.waitingForVids = { reason: lane.busyReason, at: Date.now() };
                  say(job, `⏳ Clip ${n}: esperando Google Vids (${lane.busyReason}).`);
                  await pause(15_000);
                  continue;
                }
                vidsLaneClaim = lane;
              } else if (useFlow && deps.acquireFlowLane) {
                const lane = deps.acquireFlowLane(`flow-failover:${job.docId}:${n}`, { isAlive: () => activeDocId === job.docId });
                if (!lane.ok) {
                  st.videoAttempts -= 1;
                  st.video = 'pending';
                  say(job, `⏳ Clip ${n}: esperando Google Flow Lower Priority (${lane.busyReason || 'ocupado'}).`);
                  await pause(15_000);
                  continue;
                }
                flowLaneClaim = lane;
              }
              // Skeptic R2 #3: prepare Vids image BEFORE recording 'sent' in the journal so any prep failure never leaves an orphan 'sent' entry.
              const preparedVidsImage = useVids ? await vidsReadyImage(imagePath) : '';
              // Skeptic #5 + R2 #4: re-verify switch AFTER all awaits, immediately before recording/sending on an alternate failover lane.
              if (overrideFreeLane && !deps.threeLaneBridge?.isEnabledForDoc(job.docId, String(doc.title || ''))) {
                overrideFreeLane = null;
                st.videoAttempts -= 1;
                st.video = 'pending';
                say(job, `ℹ️ Clip ${n}: interruptor de reparto apagado antes de enviar; se anula el salto de vía alternativa.`);
                continue;
              }
              if (useThreeLaneLive) {
                const pre = deps.threeLaneBridge!.beforeSend({
                  docId: job.docId,
                  docTitle: String(doc.title || ''),
                  clipNumber: n,
                  lane: activeLane,
                  prompt: String(clip.videoPrompt || clip.imagePrompt || ''),
                  imagePrompt: String(clip.imagePrompt || ''),
                  startFrameHash: startFrameHashForBridge,
                  referenceHashes: referenceHashesForBridge,
                  isPeopleClip,
                });
                if (pre.action === 'recover_saved') {
                  try {
                    const recBytes = fs.readFileSync(pre.savedPath);
                    out = { ok: true, dataUrl: `data:video/mp4;base64,${recBytes.toString('base64')}` };
                    recoveredOrderId = pre.orderId;
                    recoveredSha256 = pre.sha256;
                    recoveredLane = pre.lane;
                    say(job, `♻️ Clip ${n}: recuperando video ya descargado (${pre.lane}, 0 cr)…`);
                  } catch (e: any) {
                    st.video = 'error';
                    st.note = `No se pudo leer la descarga pendiente (${pre.orderId}): ${String(e?.message || e).slice(0, 180)}`;
                    say(job, `⚠️ Clip ${n}: ${st.note}`);
                    break;
                  }
                } else if (pre.action === 'needs_help') {
                  st.video = 'error';
                  st.note = pre.reason;
                  say(job, `⚠️ Clip ${n}: ${pre.reason}`);
                  break;
                } else {
                  liveOrderId = pre.orderId;
                }
              }
              if (!recoveredOrderId) {
                if (useVids) {
                  const vidsLimitNow = vidsConcurrencyNow();
                  const vidsMulti = vidsLimitNow > 1 || overrideFreeLane === 'vids';
                  say(job, `🎬 Clip ${n}: Vids está creando el video de ${fallbackSec} s a 1080p (intento ${st.videoAttempts}; tarda 1-2 min)…`);
                  out = await orderWithPatience('VIDS', finalVidsPrompt, [preparedVidsImage], VIDS_TIMEOUT_MS, {
                    durationSec: fallbackSec,
                    freshDoc: vidsMulti,
                    maxConcurrent: vidsLimitNow,
                    vidsDocUrl: vidsMulti ? '' : job.vidsDocUrl || '',
                    vidsDocTitle: `Huellas · ${String(doc.title || job.docId).slice(0, 80)} · clips`,
                  });
                  if (!vidsMulti && out.vidsDocUrl && out.vidsDocUrl !== job.vidsDocUrl) {
                    job.vidsDocUrl = out.vidsDocUrl;
                    saveJob(job);
                  }
                  if (!out.ok || !out.dataUrl) {
                    if (!stopNow()) deps.noteVidsIssue?.(String(out.error || 'fallo Vids'));
                  }
                  if (stopNow()) {
                    if (liveOrderId) deps.threeLaneBridge?.recordFailure(liveOrderId, { cancelled: true, error: 'Producción detenida.' });
                    return;
                  }
                  // Vids at its usage limit: people clips under three-lane NEVER jump to Gemini or Flow (Skeptic #4).
                  if (!out.ok && isLimit(out)) {
                    if (liveOrderId) {
                      deps.threeLaneBridge?.recordFailure(liveOrderId, { error: String(out.error || ''), rateLimited: true });
                      liveOrderId = '';
                    }
                    if (useThreeLaneLive && isPeopleClip) {
                      // Skeptic R2 #2: a pre-generate quota/limit rejection never generated a clip — rollback videoAttempts so paid attempts are never prematurely unlocked.
                      st.videoAttempts = Math.max(0, st.videoAttempts - 1);
                      st.video = 'error';
                      st.note = `Vids llegó a su límite en un clip con personas («${String(out.error || '').slice(0, 120)}»); no se cambia automáticamente de vía.`;
                      say(job, `⚠️ Clip ${n}: ${st.note}`);
                      break;
                    }
                    vidsOff = true;
                    triedFreeLanes.add('vids');
                    if (useThreeLaneLive && deps.threeLaneBridge) {
                      const next = deps.threeLaneBridge.chooseLiveFailover({
                        docId: job.docId,
                        docTitle: String(doc.title || ''),
                        clipNumber: n,
                        currentLane: 'vids',
                        isPeopleClip: false,
                        rateLimited: true,
                        geminiRetriesUsed: geminiGenericRetries,
                        triedLanes: triedFreeLanes,
                        vidsBusy: true,
                        geminiBusy: Boolean(geminiMediaOwner),
                        flowAvailable: isFlowFailoverAvailable(),
                        flowBusy: Boolean(deps.externalFlowBusyReason?.()),
                        flowLowerPriority0CrConfirmed: isFlowFailoverAvailable(),
                        reason: String(out.error || 'Vids llegó a su límite'),
                      });
                      if (next.action === 'failover') {
                        overrideFreeLane = next.lane;
                        st.videoAttempts -= 1;
                        st.video = 'pending';
                        say(job, `🔀 Clip ${n}: ${next.reason}`);
                        continue;
                      }
                      st.video = 'error';
                      st.note = next.reason;
                      say(job, `⚠️ Clip ${n}: ${st.note}`);
                      break;
                    }
                    if (triedFreeLanes.has('gemini')) {
                      st.video = 'error';
                      st.note = `Vids llegó a su límite tras fallar Gemini («${String(out.error || '').slice(0, 120)}»); sin vía gratuita libre.`;
                      say(job, `⚠️ Clip ${n}: ${st.note}`);
                      break;
                    }
                    overrideFreeLane = null;
                    st.videoAttempts -= 1;
                    st.video = 'pending';
                    say(job, `⏸️ Vids llegó a su límite de uso («${String(out.error || '').slice(0, 120)}»); este clip y los siguientes se hacen en Gemini.`);
                    continue;
                  }
                  if (!isContentRefusalOutcome(out)) {
                    vidsFailsInARow = out.ok ? 0 : vidsFailsInARow + 1;
                  }
                  if (vidsFailsInARow >= 2 && !(useThreeLaneLive && isPeopleClip)) {
                    vidsOff = true;
                    say(job, `⚠️ Vids falló dos veces seguidas («${String(out.error || '').slice(0, 120)}»); los videos siguientes se hacen en Gemini.`);
                  }
                } else if (useFlow) {
                  const docAspect: '16:9' | '9:16' =
                    String(doc.productionType || '').toUpperCase().includes('9X16') ||
                    String(doc.promptConfig?.SUB_OPCION_REELS || '').toUpperCase() === '9X16'
                      ? '9:16'
                      : '16:9';
                  const flowMotion = `${cleanFlowPrompt(clip.videoPrompt || clip.imagePrompt)} ${VIDEO_STABILITY_RULES}`;
                  say(job, `🎬 Clip ${n}: Flow (Lower Priority · 0 cr) está creando el video (intento ${st.videoAttempts})…`);
                  if (deps.runFlowLowerPriorityDocClip) {
                    out = await deps.runFlowLowerPriorityDocClip({
                      docId: job.docId,
                      docTitle: String(doc.title || ''),
                      clipNumber: n,
                      prompt: flowMotion,
                      imagePath,
                      durationSec: fallbackSec,
                      aspectRatio: docAspect,
                      shouldStop: stopNow,
                    });
                  } else {
                    const openDriver = deps.openOwnFlowDriver || FlowCdpDriver.open;
                    let drv: FlowCdpDriver | null = null;
                    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-doc-flow-0cr-'));
                    try {
                      drv = await openDriver(deps.dataDir, { keepBehind: Boolean(deps.closeIdleFlowChrome) && flowAutoCloseOn() });
                      drv.refuseCredits = true;
                      drv.approveOnce = true;
                      drv.activeOrderBudget = { expectedFree: true, expectedCount: 1, maxCreditsPerItem: 0 };
                      await drv.attachToFlowTab(job.flowProjectUrl);
                      const proj = await drv.ensureProject(
                        `Huellas · ${String(doc.title || job.docId).slice(0, 60)}`,
                        docAspect,
                        job.flowProjectUrl
                      );
                      if (proj.blocked?.blocked) {
                        out = { ok: false, error: proj.blocked.reason };
                      } else {
                        if (proj.projectUrl && proj.projectUrl !== job.flowProjectUrl) {
                          job.flowProjectUrl = proj.projectUrl;
                          saveJob(job);
                        }
                        const projUrl = job.flowProjectUrl || proj.projectUrl || '';
                        const dm = await drv.ensureDirectPromptMode?.({
                          projectUrl: projUrl,
                          mode: 'video',
                          preferLowerPriority: true,
                          aspectRatio: docAspect,
                        });
                        if (dm && !dm.ok) {
                          out = { ok: false, error: dm.reason || 'No se pudo confirmar modo directo Video Lower Priority en Flow.' };
                        } else {
                          const preCheck = await drv.verifyCreditsDisplayed({
                            maxCredits: 0,
                            requireLowerPriority: true,
                            requireVideoMode: true,
                            allowDisabledWhenEmpty: true,
                          });
                          if ('reason' in preCheck) {
                            out = { ok: false, error: preCheck.reason };
                          } else {
                            const att = await drv.attachApprovedOpeningImageDirect(imagePath, { projectUrl: projUrl });
                            if ('error' in att) {
                              out = { ok: false, error: att.error };
                            } else {
                              const snap = await drv.snapshotDirectGalleryKeys(projUrl);
                              if ('error' in snap) {
                                out = { ok: false, error: snap.error };
                              } else {
                                const sendRes = await drv.sendPromptAndWait(flowMotion, {
                                  timeoutMs: 10 * 60 * 1000,
                                  shouldStop: stopNow,
                                  projectUrl: projUrl,
                                  maxTotalCredits: 0,
                                  maxCreditsPerItem: 0,
                                  preferDirectMode: true,
                                  beforeClickCheck: (pt) =>
                                    drv!.verifyCreditsDisplayed({
                                      maxCredits: 0,
                                      requireLowerPriority: true,
                                      requireVideoMode: true,
                                      ...(pt ? { point: pt } : {}),
                                    }),
                                });
                                if (sendRes.blocked) {
                                  out = { ok: false, error: sendRes.blockedReason || 'Google Flow pidió verificación en Chrome.' };
                                } else if (drv.creditsRefused || drv.creditsExceededReason) {
                                  out = { ok: false, error: drv.creditsExceededReason || 'Flow no mostró 0 créditos: detenido antes de generar.' };
                                } else if (!sendRes.ok) {
                                  out = { ok: false, error: sendRes.error || 'Flow no devolvió el video.' };
                                } else {
                                  const dl = await drv.waitAndDownloadNewDirectVideo1080p(snap.keys, dlDir, {
                                    projectUrl: projUrl,
                                    timeoutMs: 10 * 60 * 1000,
                                    shouldStop: stopNow,
                                  });
                                  if (!dl.ok || !('filePath' in dl) || !dl.filePath || !fs.existsSync(dl.filePath)) {
                                    out = { ok: false, error: String(('error' in dl && dl.error) || 'No se pudo descargar el video 1080p de Flow.') };
                                  } else {
                                    const mp4Buf = fs.readFileSync(dl.filePath);
                                    out = { ok: true, dataUrl: `data:video/mp4;base64,${mp4Buf.toString('base64')}` };
                                  }
                                }
                              }
                            }
                          }
                        }
                      }
                    } catch (e: any) {
                      out = { ok: false, error: String(e?.message || e) };
                    } finally {
                      try {
                        drv?.close();
                      } catch {}
                      try {
                        fs.rmSync(dlDir, { recursive: true, force: true });
                      } catch {}
                    }
                  }
                } else {
                  say(job, `🎬 Clip ${n}: Gemini está creando el video de 10 s (intento ${st.videoAttempts}; tarda 2-4 min)…`);
                  out = await orderWithPatience('VIDEO', finalGeminiPrompt, [imagePath, ...attachedRefs.map((a) => a.file)], VIDEO_TIMEOUT_MS);
                }
              }
            } finally {
              vidsLaneClaim?.release();
              vidsLaneClaim = null;
              flowLaneClaim?.release?.();
              flowLaneClaim = null;
            }
            if (stopNow()) {
              if (liveOrderId) deps.threeLaneBridge?.recordFailure(liveOrderId, { cancelled: true, error: 'Producción detenida.' });
              return;
            }
            if (!out.ok || !out.dataUrl) {
              if (liveOrderId && deps.threeLaneBridge) {
                const failRec = deps.threeLaneBridge.recordFailure(liveOrderId, {
                  error: String(out.error || ''),
                  rateLimited: isLimit(out),
                  contentRefused: isContentRefusalOutcome(out),
                });
                liveOrderId = '';
                if (failRec.disposition === 'captcha_or_login' || failRec.disposition === 'uncertain') {
                  st.video = 'error';
                  st.note = failRec.reason;
                  say(job, `⚠️ Clip ${n}: ${failRec.reason}`);
                  break;
                }
                if (failRec.canFailover && !isPeopleClip && activeLane !== 'flow') {
                  const next = deps.threeLaneBridge.chooseLiveFailover({
                    docId: job.docId,
                    docTitle: String(doc.title || ''),
                    clipNumber: n,
                    currentLane: activeLane,
                    isPeopleClip,
                    rateLimited: isLimit(out),
                    geminiRetriesUsed: geminiGenericRetries,
                    triedLanes: triedFreeLanes,
                    vidsBusy: Boolean(deps.externalVidsBusyReason?.()),
                    geminiBusy: Boolean(geminiMediaOwner),
                    flowAvailable: isFlowFailoverAvailable(),
                    flowBusy: Boolean(deps.externalFlowBusyReason?.()),
                    flowLowerPriority0CrConfirmed: isFlowFailoverAvailable(),
                    reason: failRec.reason,
                  });
                  if (next.action === 'retry_same') {
                    geminiGenericRetries += 1;
                    st.videoAttempts -= 1;
                    st.video = 'pending';
                    say(job, `🔄 Clip ${n}: ${next.reason}`);
                    continue;
                  }
                  if (next.action === 'failover') {
                    triedFreeLanes.add(activeLane);
                    overrideFreeLane = next.lane;
                    st.videoAttempts -= 1;
                    st.video = 'pending';
                    say(job, `🔀 Clip ${n}: ${next.reason}`);
                    continue;
                  }
                }
              }
              if (giveUpOnLimit(out)) return;
              if (isContentRefusalOutcome(out)) {
                st.video = 'error';
                st.note = `${useVids ? 'Vids' : 'Gemini'} rechazó el pedido por contenido («${String(out.error || '').slice(0, 140)}»); no se reintenta el mismo prompt.`;
                say(job, `⚠️ Clip ${n}: ${st.note}`);
                break;
              }
              st.video = 'error';
              st.note = String(out.error || `${useVids ? 'Vids' : 'Gemini'} no devolvió el video.`).slice(0, 300);
              say(job, `⚠️ Clip ${n}: ${st.note}`);
              if (st.videoAttempts < MAX_VIDEO_ATTEMPTS) {
                await pause(30_000);
                continue;
              }
              break;
            }
            // Saving the video writes its first frame as NN_Imagen_Inicial_<texto>.jpg: the full-size picture is put
            // back, and a frame written under another name leaves
            let keptPicture: Buffer | null = null;
            let keptStat: { atimeSec: number; mtimeSec: number } | null = null;
            try {
              keptPicture = fs.readFileSync(imagePath);
            } catch {}
            try {
              const stImg = fs.statSync(imagePath);
              keptStat = { atimeSec: Math.floor(stImg.atimeMs / 1000), mtimeSec: Math.floor(stImg.mtimeMs / 1000) };
            } catch {}
            const picturesBefore = new Set(picturesOf(n));
            const videoBase = imageFile.replace(/_Imagen_Inicial_/i, '_').replace(/\.(png|jpe?g|webp)$/i, '');
            let pairedLiveSha = recoveredSha256;
            if (liveOrderId && deps.threeLaneBridge) {
              const comma = String(out.dataUrl || '').indexOf(',');
              if (comma > 0) {
                const mp4Bytes = Buffer.from(String(out.dataUrl).slice(comma + 1), 'base64');
                const paired = deps.threeLaneBridge.recordDownloaded(liveOrderId, `${videoBase}.mp4`, mp4Bytes);
                if (paired.ok && paired.sha256) pairedLiveSha = paired.sha256;
              }
            }
            let savedVideo = '';
            try {
              savedVideo = (await saveChecked('05_Clips_Video', videoBase, out.dataUrl, 'video')).fileName;
            } catch (e: any) {
              const diag = e?.__videoSaveDiag || {};
              console.error(
                '[GeminiProd] saveChecked video failed:',
                formatVideoSaveErrorLog(
                  {
                    context: 'saveChecked',
                    fileName: videoBase,
                    bytes: Number(diag.bytes) || 0,
                    rssMB: Number(diag.rssMB) || currentRssMB(),
                    lastStep: String(diag.lastStep || 'unknown'),
                    rescuePath: String(diag.rescuePath || ''),
                    extra: {
                      docId: job.docId,
                      clip: n,
                      dataUrlLen: typeof out.dataUrl === 'string' ? out.dataUrl.length : 0,
                      dataUrlHead: typeof out.dataUrl === 'string' ? out.dataUrl.slice(0, 80) : '',
                    },
                  },
                  e
                )
              );
              if (liveOrderId) {
                // Keep journal in 'downloaded_pending_save' so the next attempt/run recovers at 0 cr,
                // while releasing the in-memory activeOrders slot.
                deps.threeLaneBridge?.releaseActiveOrder(liveOrderId);
                liveOrderId = '';
              }
              st.video = 'error';
              st.note = `No se pudo guardar el video: ${String(e?.message || e).slice(0, 200)}`;
              say(job, `⚠️ Clip ${n}: ${st.note}`);
              if (st.videoAttempts < MAX_VIDEO_ATTEMPTS) {
                await pause(30_000);
                continue;
              }
              break;
            }
            if (liveOrderId && deps.threeLaneBridge) {
              deps.threeLaneBridge.recordCompleted(liveOrderId, path.join(clipsDir, savedVideo), pairedLiveSha);
              liveOrderId = '';
            } else if (recoveredOrderId && deps.threeLaneBridge) {
              deps.threeLaneBridge.recordCompleted(recoveredOrderId, path.join(clipsDir, savedVideo), recoveredSha256, { recovered: true });
              recoveredOrderId = '';
            }
            if (keptPicture) {
              try {
                const tmp = `${imagePath}.${process.pid}.keep`;
                fs.writeFileSync(tmp, keptPicture);
                fs.renameSync(tmp, imagePath);
                if (keptStat) {
                  try {
                    fs.utimesSync(imagePath, keptStat.atimeSec, keptStat.mtimeSec);
                  } catch {}
                }
              } catch {}
            }
            for (const f of picturesOf(n)) {
              if (f !== imageFile && !picturesBefore.has(f)) {
                try {
                  fs.unlinkSync(path.join(clipsDir, f));
                } catch {}
              }
            }
            videoFile = savedVideo || clipVideoOf(listDir(clipsDir), n);
            st.video = 'done';
            st.videoFile = videoFile;
            st.lastVideoEngine =
              recoveredLane === 'vids' ? 'VIDS' : recoveredLane === 'gemini' ? 'GEMINI' : useVids ? 'VIDS' : 'GEMINI';
            st.replaceVideo = undefined;
            // made again here: what a «Rehacer» pressed in «Flow (automático)» had left asked of Flow is not owed any more
            if (!isFramePairClip(clip)) st.redoAsked = st.redoPictures = st.redoReason = st.redoSent = undefined;
            // the documentary points at the new video now, not when a tab with Etapa 6 visible links it (12/17/2026)
            try {
              if (videoFile) deps.linkClipVideo?.(job.docId, root, n, videoFile);
            } catch (e) {
              console.warn('[GeminiProd] No se pudo enlazar el video del clip', n, e);
            }
            st.review = undefined;
            st.note = noteWithSheet(st);
            st.updatedAt = Date.now();
            say(job, `✅ Clip ${n}: video guardado (${videoFile}).`);
          }
          if (!opts.review) break;
          // ---- review ----
          const clipVideoFull = path.join(clipsDir, videoFile);
          const clipFramesDir = path.join(dir, 'fotogramas', job.docId.replace(/[^a-zA-Z0-9_-]/g, '_'), `clip_${n}`);
          const prefilter = await inspectClipLocally(deps.ffmpegPath(), clipVideoFull, clip, runBackgroundProcess, {
            skipCutCheck: Boolean(cameraTurnOf(clip)),
          });
          let review: ClipReview;
          if (prefilter.reject) {
            review = {
              verdict: 'bad',
              cause: 'video',
              objects: '',
              people: '',
              summary: prefilter.reason,
              fix: prefilter.fix,
              at: Date.now(),
              videoFile,
            };
            st.review = review;
            st.reviews = [...(st.reviews || []), review].slice(-6);
            say(job, `⚡ Clip ${n} (pre-filtro local): ❌ ${review.summary.slice(0, 220)}`);
          } else {
            job.current = { kind: 'review', clip: n, since: Date.now() };
            say(job, `🔍 Clip ${n}: Gemini revisa el clip con hoja 4×4…`);
            const clipDur = prefilter.durationSec || clipSeconds(clip, fallbackSec);
            const frames = await reviewFrames(deps.ffmpegPath(), clipVideoFull, clipFramesDir, runBackgroundProcess, {
              durationSec: clipDur,
            });
            const frameTimes = frames.flatMap((f) => f.times || [f.t]);
            let reviewFiles = [
              clipVideoFull,
              ...(imageFile ? [path.join(clipsDir, imageFile)] : []),
              ...frames.map((f) => f.file),
            ];
            let continuityRefs: Array<{ tag: string; category?: string }> | undefined;
            if (refCacheOn()) {
              const strip = await prepareClipRefStrip({
                storeRoot: refCacheRoot,
                docId: job.docId,
                docFolder: root,
                docReferences: Array.isArray(doc.references) ? doc.references : [],
                clip,
                extraTags: tagsOf(clip),
                preferCache: false,
                outJpgPath: path.join(clipFramesDir, 'tira_refs.jpg'),
                ffmpegBin: deps.ffmpegPath(),
              });
              if (strip.stripPath && refCacheOn()) {
                const merged = mergeStripIntoVideoReviewAttachments({
                  baseFiles: reviewFiles,
                  frames,
                  stripPath: strip.stripPath,
                  enabled: refCacheOn(),
                });
                if (merged.stripAttached) {
                  reviewFiles = merged.files;
                  continuityRefs = strip.refs;
                }
              }
            }
            const revPrompt = reviewPromptFor(clip, frameTimes, {
              durationSec: clipDur,
              contactSheet: frames.some((f) => f.contactSheet),
              localNotes: prefilter.notes,
              continuityRefs,
            });
            let rev: OrderOutcome;
            try {
              rev = await orderWithPatience('REVIEW', revPrompt, reviewFiles, REVIEW_TIMEOUT_MS);
              if (!rev.ok && !stopNow() && !isLimit(rev)) {
                await pause(60_000);
                if (!stopNow()) rev = await orderWithPatience('REVIEW', revPrompt, reviewFiles, REVIEW_TIMEOUT_MS);
              }
            } finally {
              try {
                fs.rmSync(clipFramesDir, { recursive: true, force: true });
              } catch {}
            }
            if (stopNow()) return;
            if (!rev.ok || !rev.text) {
              const why = `Revisión: ${String(rev.error || 'sin respuesta').slice(0, 200)}`;
              // Skeptic R2 #2: report Vids issue BEFORE giveUpOnLimit(rev) can return early!
              if (st.lastVideoEngine === 'VIDS') deps.noteVidsIssue?.(why);
              if (giveUpOnLimit(rev)) return;
              st.note = noteWithSheet(st, why);
              say(job, `⚠️ Clip ${n}: no se pudo revisar (${why}). Queda para revisarlo a mano.`);
              break;
            }
            review = { ...parseReview(rev.text), at: Date.now(), videoFile };
            st.review = review;
            st.reviews = [...(st.reviews || []), review].slice(-6);
            // Skeptic #2: record Vids adaptive success ONLY after favorable review; any warn/bad lowers limit to 1.
            if (st.lastVideoEngine === 'VIDS') {
              if (review.verdict === 'ok') deps.noteVidsSuccess?.();
              else deps.noteVidsIssue?.(String(review.summary || `veredicto ${review.verdict}`));
            }
            const icon = review.verdict === 'ok' ? '✅' : review.verdict === 'warn' ? '⚠️' : '❌';
            say(job, `${icon} Clip ${n}: ${review.summary.slice(0, 220)}`);
          }
          if (review.verdict !== 'bad') break;
          if (
            decideClipVideoRoute({
              clip,
              docFlowVideoEngine: doc.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER',
              references: doc.references,
            }).isPeopleClip
          ) {
            st.peopleFailedAttempts = (st.peopleFailedAttempts || 0) + 1;
            st.lastVideoEngine = st.lastVideoEngine || (job.engine === 'VIDS' ? 'VIDS' : 'GEMINI');
            syncClipHistory(job, clip, st);
          }
          // ❌ with every video try used: it stays for the user (nothing is thrown away)
          if (st.videoAttempts >= MAX_VIDEO_ATTEMPTS) {
            st.note = noteWithSheet(st, `❌ sigue mal tras ${st.videoAttempts} intentos: revísalo a mano.`);
            say(job, `❌ Clip ${n}: ${st.note}`);
            break;
          }
          // the fault is in the picture and its two pictures are used (12/18/2026): another video from it fails the
          // same way (Video 35, clip 92: three videos), so the clip stays for the user
          if (imageCheckOn && review.cause === 'imagen' && (st.imageCheck?.gaveUp || (st.imageChecks || 0) >= MAX_IMAGE_CHECKS)) {
            // ⚠️ (for the user to decide), never a silent ❌: the review's own ❌ stays in its history
            if (!st.imageCheck?.gaveUp) stats.gaveUp += 1;
            st.review = { ...review, verdict: 'warn' };
            st.reviews = [...(st.reviews || []).slice(0, -1), review];
            st.note = noteWithSheet(st, `⚠️ Por la imagen inicial: «${review.summary.slice(0, 160)}». Ya se probaron ${MAX_IMAGE_CHECKS} imágenes, así que el video se queda así para que decidas (🖼️ Rehacer imagen y video).`);
            say(job, `⚠️ Clip ${n}: ${st.note}`);
            break;
          }
          // the rejected video stays in the folder (and the documentary keeps pointing at it) until the new one is
          // saved, which removes it; a copy goes to the job's «rechazados» folder for comparing (12/17/2026)
          const marker = replaceMarkerFor(clipsDir, videoFile);
          if (!marker) {
            st.note = noteWithSheet(st, '❌ no se encontró el video rechazado en la carpeta: revísalo a mano.');
            say(job, `⚠️ Clip ${n}: ${st.note}`);
            break;
          }
          keepCopyOut(path.join(clipsDir, videoFile), rejectDir);
          st.replaceVideo = marker;
          st.video = 'pending';
          // the picture first when the fault was already in it (twice at most), else only the video; with the check
          // of the pictures on, the new picture is checked before its video (the loop's checkImage), within its cap
          if (review.cause === 'imagen' && (imageCheckOn || st.imageAttempts < MAX_IMAGE_ATTEMPTS * 2)) {
            say(job, `🔁 Clip ${n}: el fallo viene de la imagen inicial; se rehace la imagen y luego el video.`);
            if (imageFile) keepCopyOut(path.join(clipsDir, imageFile), rejectDir);
            const r = await makeImage(clip, st, true);
            if (r === 'stop') return;
            if (r === 'fail') break;
          } else {
            say(job, `🔁 Clip ${n}: se rehace el video.`);
          }
        }
        finished = true;
        saveJob(job);
      }
    };

    try {
      await Promise.all([imageWorker(), videoWorker()]);
    } finally {
      finishPreAnimateQueue();
    }
  }

  let activeDocId = '';
  let activeDocTitle = '';
  /** Flow stopped it for something only the owner can do in its window: signing in, a CAPTCHA, saying no to credits. */
  const stoppedForOwner = (job: ProdJob) =>
    job.engine === 'FLOW_AUTO' &&
    job.phase === 'error' &&
    /iniciar sesión|inicio de sesión|verificación|CAPTCHA|gastar créditos|créditos.*antes de gastar|Confirmar con el dueño/i.test(job.lastError || '');

  const startJob = (docId: string, opts: { scope: 'all' | 'refs' | 'clips'; fromClip?: number; onlyClips?: number[]; review: boolean }) => {
    const job = loadJob(docId);
    job.running = true;
    job.stopRequested = false;
    job.phase = opts.scope === 'clips' ? 'clips' : 'refs';
    job.scope = opts.scope;
    job.review = opts.review;
    job.startedAt = Date.now();
    job.finishedAt = undefined;
    job.lastError = undefined;
    // Every start gives the clips that are not finished their full number of tries again
    for (const st of Object.values(job.clips)) {
      if (st.video !== 'done') {
        st.imageAttempts = 0;
        st.videoAttempts = 0;
        st.imageChecks = 0;
      }
    }
    // what the checks of the pictures cost, counted per run (12/18/2026)
    job.imageCheckStats = { checked: 0, rejected: 0, remade: 0, gaveUp: 0, ms: 0, waitMs: 0 };
    activeDocId = docId;
    activeDocTitle = String(findDoc(docId)?.title || '');
    letFileReviewGo('Empezó una producción automática: la revisión del archivo se soltó. Vuelve a pedirla cuando termine.');
    say(
      job,
      job.engine === 'FLOW_AUTO'
        ? '▶️ Empezando en Google Flow automático (CDP sin extensión · lotes de 10 · 1080p)…'
        : job.engine === 'VIDS'
        ? '▶️ Empezando: imágenes en Gemini web, videos en Google Vids…'
        : '▶️ Empezando en Gemini web…'
    );
    void (async () => {
      try {
        await runJob(job, opts);
        if (job.stopRequested) {
          job.phase = 'stopped';
          say(job, '⏹️ Parado. Pulsa «Retomar» para seguir donde se quedó.');
        } else if (job.phase !== 'limit' && job.phase !== 'error') {
          // «error»: Flow stopped it (a check to pass, downloads that failed) and has said why. It is not finished (below).
          job.phase = 'done';
          let filesNow: string[] = [];
          let dirNow = '';
          try {
            const d = peekDoc(job.docId);
            const r = d ? deps.resolveDocFolder(d) : '';
            dirNow = r ? path.join(r, '05_Clips_Video') : '';
            filesNow = dirNow ? listDir(dirNow) : [];
          } catch {}
          const states = Object.values(job.clips).filter((c) => !staleState(c, dirNow, filesNow, c.n));
          const withProblems = states.filter((c) => c.image === 'error' || c.video === 'error' || c.review?.verdict === 'bad').length;
          const toDecide = states.filter(
            (c) => !(c.image === 'error' || c.video === 'error' || c.review?.verdict === 'bad') && (c.review?.verdict === 'warn' || c.imageCheck?.gaveUp || c.noSheet)
          ).length;
          const ic = job.imageCheckStats;
          if (ic && (ic.checked || ic.gaveUp)) {
            say(
              job,
              `🔎 Revisión de las imágenes iniciales: ${ic.checked} revisada(s), ${ic.rejected} con ❌, ${ic.remade || 0} rehecha(s)${
                ic.gaveUp ? `, ${ic.gaveUp} clip(s) marcado(s) 🖼️⚠️ para decidir` : ''
              }; ${ic.checked ? Math.round(ic.ms / ic.checked / 1000) : 0} s de media por revisión y ${Math.round(ic.waitMs / 1000)} s que los videos esperaron por ellas.`
            );
          }
          const refsFailed = Object.values(job.refs).filter((r) => r.status === 'error').length;
          const waitingVids = states.filter((c) => c.video === 'pending' && /Google Vids/i.test(c.note || '')).length;
          say(
            job,
            withProblems || toDecide || refsFailed
              ? `🏁 Terminado. Quedan ${withProblems} clip(s) con ❌ o error, ${toDecide} con ⚠️ para decidir${
                  waitingVids ? `, ${waitingVids} esperando a Google Vids` : ''
                }${
                  refsFailed ? ` y ${refsFailed} referencia(s) sin imagen` : ''
                }: míralos en la lista.`
              : waitingVids
                ? `🏁 Terminado. Quedan ${waitingVids} clip(s) esperando a Google Vids: míralos en la lista.`
                : '🏁 Terminado: no queda nada por hacer en Gemini para este documental.'
          );
        }
        if (!job.stopRequested && stoppedForOwner(job) && deps.closeIdleFlowChrome) {
          flowChromeLog(`✋ Producción parada por CAPTCHA o inicio de sesión: ${job.lastError} La ventana de Flow se queda abierta y delante.`);
          void showDedicatedFlowChrome().catch(() => {});
        }
      } catch (e: any) {
        job.phase = 'error';
        job.lastError = String(e?.message || e);
        say(job, `⛔ ${job.lastError}`);
      } finally {
        job.running = false;
        job.current = undefined;
        job.finishedAt = Date.now();
        // nothing stays «working» once the job is over
        for (const st of Object.values(job.clips)) {
          if (st.image === 'working') st.image = 'pending';
          if (st.video === 'working') st.video = 'pending';
        }
        for (const r of Object.values(job.refs)) if (r.status === 'working') r.status = 'pending';
        if (activeDocId === docId) {
          activeDocId = '';
          activeDocTitle = '';
          parallelSessionActive = false;
        }
        saveJob(job);
        // the push to GitHub held back while this ran goes out now (server/githubPushGap.ts)
        try {
          if (!anyRunning()) deps.onProductionIdle?.();
        } catch {}
      }
    })();
    return job;
  };

  // Cached CDP readiness check (refreshed every 10s so /status stays instant)
  let flowCdpCache: {
    at: number;
    ready: boolean;
    source: string;
    dedicatedReady: boolean;
    dedicatedInitialized: boolean;
    hint: string;
  } = { at: 0, ready: false, source: '', dedicatedReady: false, dedicatedInitialized: false, hint: '' };
  const refreshFlowCdpCache = async (force = false) => {
    const now = Date.now();
    if (!force && now - flowCdpCache.at < 10_000) return flowCdpCache;
    const chk = await checkFlowCdpAvailability(deps.dataDir);
    flowCdpCache = {
      at: now,
      ready: chk.ready,
      source: chk.source || '',
      dedicatedReady: Boolean(chk.dedicatedProfileReady),
      dedicatedInitialized: Boolean(chk.dedicatedProfileInitialized),
      hint: chk.hint,
    };
    return flowCdpCache;
  };

  // ---------------------------------------------------------------- routes
  // The sheets that each clip's pictures go with, for the panel, which asks every 4 seconds: read once per version of the
  // documentary (after a change the store lends another object), for a long one takes a quarter of a second
  const sheetsRead = new WeakMap<object, Map<number, string[]>>();
  const sheetsPerClip = (doc: any): Map<number, string[]> => {
    let of = sheetsRead.get(doc);
    if (!of) {
      const people = pictureSheetsOf(doc);
      of = new Map<number, string[]>();
      for (const c of doc.clips) of.set(Number(c?.clipNumber), Array.from(new Set([...people(c), ...people(c, 'end')].map((x) => x.tag))));
      sheetsRead.set(doc, of);
    }
    return of;
  };
  const summary = (job: ProdJob) => {
    const doc = peekDoc(job.docId);
    const clips: any[] = Array.isArray(doc?.clips) ? doc.clips : [];
    const refs: any[] = Array.isArray(doc?.references) ? doc.references : [];
    let root = '';
    try {
      root = doc ? deps.resolveDocFolder(doc) : '';
    } catch {}
    const clipFiles = root ? listDir(path.join(root, '05_Clips_Video')) : [];
    const refFiles = root ? listDir(path.join(root, '04_Referencias')) : [];
    const clipRows = clips
      .filter((c: any) => Number(c?.clipNumber) > 0)
      .sort((a: any, b: any) => Number(a.clipNumber) - Number(b.clipNumber))
      .map((c: any) => {
        const n = Number(c.clipNumber);
        const raw = job.clips[String(n)];
        const baseSt = staleState(raw, root ? path.join(root, '05_Clips_Video') : '', clipFiles, n) ? undefined : raw;
        const st = baseSt && (!baseSt.clipKey || baseSt.clipKey === clipIdentityKey(c)) ? baseSt : undefined;
        const sheets = sheetsPerClip(doc).get(n);
        const clipsDirForSummary = root ? path.join(root, '05_Clips_Video') : '';
        let livePreFp = '';
        if (st?.preAnimateCheck?.hash && clipsDirForSummary) {
          if (initialImageOf(clipFiles, n)) {
            livePreFp = clipPreAnimateFingerprint(clipsDirForSummary, clipFiles, c).fp;
          } else if (job.engine === 'FLOW_AUTO') {
            const liveFlowTmp = activeFlowTempImages.get(job.docId)?.get(n);
            const liveImgSig = liveFlowTmp ? fileStatSig(liveFlowTmp) : '';
            if (liveImgSig) {
              const prevFile = n > 1 ? clipVideoOf(clipFiles, n - 1) : '';
              const prevClipHash = prevFile ? fileStatSig(path.join(clipsDirForSummary, prevFile)) : '';
              livePreFp = computePreAnimateFingerprint({
                imageHash: liveImgSig,
                videoPrompt: c.isStaticBroll ? '' : String(c.videoPrompt || ''),
                imagePrompt: String(c.imagePrompt || ''),
                narration: clipNarrationText(c),
                prevClipHash,
              });
            }
          }
        }
        const validPreAnimate =
          st?.preAnimateCheck && livePreFp && st.preAnimateCheck.hash === livePreFp ? st.preAnimateCheck : null;
        return {
          n,
          broll: Boolean(c.isStaticBroll),
          ...(isPortalClip(c) ? { portal: true } : {}),
          archive: c.brollOrigin === 'archive' && c.archiveStatus === 'found',
          // a portal scene has two plates instead of an initial image
          hasImage: isPortalClip(c)
            ? Boolean(portalPlateFileOf(clipFiles, n, 'A') && portalPlateFileOf(clipFiles, n, 'B'))
            : Boolean(initialImageOf(clipFiles, n)),
          hasVideo: Boolean(clipVideoOf(clipFiles, n)),
          image: st?.image || '',
          video: st?.video || '',
          imageAttempts: st?.imageAttempts || 0,
          videoAttempts: st?.videoAttempts || 0,
          review: st?.review || null,
          imageCheck: st?.imageCheck
            ? { verdict: st.imageCheck.verdict, summary: st.imageCheck.summary, mustSee: st.imageCheck.mustSee || '', mustNot: st.imageCheck.mustNot || '', gaveUp: Boolean(st.imageCheck.gaveUp), at: st.imageCheck.at }
            : null,
          preAnimateCheck: validPreAnimate
            ? {
                verdict: validPreAnimate.verdict,
                summary: validPreAnimate.summary,
                ...(validPreAnimate.luzVela ? { luzVela: validPreAnimate.luzVela } : {}),
                mode: 'warn-only',
                blocked: false,
                hasPrevFrame: Boolean(validPreAnimate.hasPrevFrame),
                at: validPreAnimate.at,
              }
            : null,
          waitingForVids: st?.waitingForVids && st.video !== 'done' ? st.waitingForVids : null,
          pendingCandidate: st?.pendingCandidate
            ? {
                file: st.pendingCandidate.file,
                verdict: st.pendingCandidate.verdict,
                reason: st.pendingCandidate.reason,
                at: st.pendingCandidate.at,
              }
            : null,
          note: st?.note || '',
          ...(sheets?.length ? { sheets } : {}),
        };
      });
    const refRows = refs
      .filter((r: any) => r && r.tag)
      .map((r: any) => {
        const tag = `@${String(r.tag).trim().replace(/^@+/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_')}`;
        const st = job.refs[tag];
        // in Flow, whether its project has it, once a run has looked: one made in Gemini is only in the folder
        const hasFile = job.engine === 'FLOW_AUTO' && st?.status ? st.status === 'done' : Boolean(referenceFileOf(refFiles, tag));
        return { tag, category: r.category || '', hasFile, status: st?.status || '', note: st?.note || '' };
      });
    return {
      ok: true,
      docId: job.docId,
      engine: job.engine,
      vidsDocUrl: job.vidsDocUrl || '',
      flowProjectUrl: job.flowProjectUrl || '',
      flowChatUrl: job.flowChatUrl || '',
      flowCdpReady: flowCdpCache.ready,
      flowCdpSource: flowCdpCache.source,
      flowDedicatedReady: flowCdpCache.dedicatedReady,
      flowDedicatedInitialized: flowCdpCache.dedicatedInitialized,
      flowCdpHint: flowCdpCache.hint,
      ...(deps.closeIdleFlowChrome ? { flowAutoClose: flowAutoCloseOn() } : {}),
      running: job.running,
      stopRequested: Boolean(job.stopRequested),
      phase: job.phase,
      step: job.step,
      current: job.current || null,
      startedAt: job.startedAt || 0,
      finishedAt: job.finishedAt || 0,
      lastError: job.lastError || '',
      log: job.log.slice(-25),
      otherDocRunning: activeDocId && activeDocId !== job.docId ? activeDocId : '',
      extensionSeenAgoMs: deps.extensionSeenAgoMs(),
      folderFound: Boolean(root),
      clips: clipRows,
      refs: refRows,
      vidsPendingClips: clipRows.filter((r) => Boolean(r.waitingForVids)).map((r) => r.n),
      vidsPendingReason: clipRows.find((r) => Boolean(r.waitingForVids))?.waitingForVids?.reason || '',
    };
  };

  app.post('/api/gemini-prod/flow-chrome/launch', async (req: any, res: any) => {
    const docId = String(req.body?.docId || '').trim();
    const job = docId ? loadJob(docId) : null;
    const targetUrl = String(req.body?.url || job?.flowProjectUrl || 'https://flow.google.com/').trim();
    const interactive = req.body?.interactive === true;
    const keepBehind = !interactive;
    const launched = await launchDedicatedFlowChrome(targetUrl, { keepBehind });
    if (launched.ok && interactive) {
      await showDedicatedFlowChrome().catch(() => {});
    }
    await refreshFlowCdpCache(true);
    if (!launched.ok) {
      return res.status(500).json({ ok: false, error: launched.error || 'No se pudo abrir Chrome dedicado.', ...launched });
    }
    return res.json({
      ok: true,
      alreadyRunning: Boolean(launched.alreadyRunning),
      keepBehind,
      httpBase: launched.httpBase,
      profileDir: launched.profileDir,
      flowCdpSource: flowCdpCache.source,
      flowDedicatedReady: flowCdpCache.dedicatedReady,
      flowDedicatedInitialized: flowCdpCache.dedicatedInitialized,
      flowCdpHint: flowCdpCache.hint,
    });
  });

  // ---- the Chrome dedicated to Flow closes by itself after 8 minutes unused (server/flowChromeKeeper.ts) ----
  // The switch is a file, read on every look: turning it off or on needs no restart. Off, everything is as before: the
  // window opens in front and stays there.
  const flowStaysOpenFile = path.join(dir, 'cierre-chrome-flow-apagado');
  function flowAutoCloseOn() {
    return !fs.existsSync(flowStaysOpenFile);
  }
  /** Flow stopped a production to ask the owner for something in that very window: it stays there for them. */
  const flowAwaitsOwner = () => [...jobs.values()].some((j) => stoppedForOwner(j) && Date.now() - (j.finishedAt || 0) < 12 * 60 * 60 * 1000);
  if (deps.closeIdleFlowChrome) {
    createFlowChromeKeeper({
      enabled: flowAutoCloseOn,
      busy: () =>
        anyRunning()
          ? 'hay una producción en marcha'
          : flowChromeActiveOps() > 0
          ? 'hay una orden o espera activa en Flow'
          : anyPovActive()
          ? 'se están haciendo las tomas de un Tráiler 3'
          : fileReviews.size
          ? 'Gemini está revisando un archivo'
          : flowAwaitsOwner()
          ? 'Flow espera algo del dueño en esa ventana'
          : '',
      lastUsedAt: flowChromeLastUsedAt,
      look: lookAtFlowChrome,
      close: closeDedicatedFlowChrome,
      log: flowChromeLog,
    }).start();
  }
  app.post('/api/gemini-prod/flow-chrome/auto-close', (req: any, res: any) => {
    const on = req.body?.on;
    if (typeof on !== 'boolean') return res.status(400).json({ ok: false, error: 'Falta decir si se enciende o se apaga.' });
    try {
      if (on) fs.rmSync(flowStaysOpenFile, { force: true });
      else fs.writeFileSync(flowStaysOpenFile, 'Mientras exista este archivo, el Chrome de Flow no se cierra solo y su ventana se abre delante, como antes.\n');
    } catch (e: any) {
      return res.status(500).json({ ok: false, error: `No se pudo guardar: ${String(e?.message || e).slice(0, 160)}` });
    }
    flowChromeLog(on ? 'Cierre automático encendido.' : 'Cierre automático apagado: se queda abierto.');
    return res.json({ ok: true, flowAutoClose: flowAutoCloseOn() });
  });

  app.get('/api/gemini-prod/status', async (req: any, res: any) => {
    const docId = String(req.query?.docId || '').trim();
    if (!docId) return res.status(400).json({ ok: false, error: 'Falta docId.' });
    const job = loadJob(docId);
    if (job.engine === 'FLOW_AUTO') await refreshFlowCdpCache();
    res.json(summary(job));
  });

  app.post('/api/gemini-prod/engine', async (req: any, res: any) => {
    const docId = String(req.body?.docId || '').trim();
    const rawEngine = String(req.body?.engine || '').toUpperCase();
    const engine: GeminiProdEngine =
      rawEngine === 'FLOW_AUTO' ? 'FLOW_AUTO' : rawEngine === 'GEMINI' ? 'GEMINI' : rawEngine === 'VIDS' ? 'VIDS' : 'FLOW';
    if (!docId || !findDoc(docId)) return res.status(404).json({ ok: false, error: 'No se encontró el documental.' });
    const job = loadJob(docId);
    if (job.running && engine === 'FLOW') return res.status(409).json({ ok: false, error: 'Para primero el trabajo en marcha.' });
    job.engine = engine;
    saveJob(job);
    if (engine === 'FLOW_AUTO') await refreshFlowCdpCache();
    res.json(summary(job));
  });

  app.post('/api/gemini-prod/start', (req: any, res: any) => {
    const docId = String(req.body?.docId || '').trim();
    const doc = docId ? findDoc(docId) : null;
    if (!doc) return res.status(404).json({ ok: false, error: 'No se encontró el documental.' });
    if (anyPovActive()) {
      const parallelOk =
        canRunParallelDocAndShort(docId, String(doc?.title || '')) &&
        allActivePovAllowParallelDoc();
      if (!parallelOk) {
        return res.status(409).json({ ok: false, error: 'Gemini está haciendo las escenas de un Tráiler 3 «Tú estás ahí» (solo hace un video a la vez): espera a que termine.' });
      }
      parallelSessionActive = true;
    }
    const job = loadJob(docId);
    if (job.engine === 'FLOW') return res.status(409).json({ ok: false, error: 'Este documental está en «Flow (a mano)». Cambia a «Flow (automático)», «Gemini» o «Vids» primero.' });
    if (job.running) return res.json(summary(job));
    if (activeDocId && activeDocId !== docId) {
      return res.status(409).json({ ok: false, error: 'Gemini ya está trabajando en otro documental (solo hace un video a la vez). Para ese primero.' });
    }
    const scopeRaw = String(req.body?.scope || 'all');
    const scope: 'all' | 'refs' | 'clips' = scopeRaw === 'refs' || scopeRaw === 'clips' ? scopeRaw : 'all';
    const fromClip = Number(req.body?.fromClip) || undefined;
    const onlyClips = Array.isArray(req.body?.onlyClips)
      ? req.body.onlyClips.map((x: any) => Number(x)).filter((x: number) => x > 0)
      : undefined;
    const review = req.body?.review !== false;
    // «Rehacer» a clip by hand: its video is marked to be replaced (it stays in the folder until the new one is saved; a
    // copy goes to the job's «rechazados» folder), the picture leaves when asked, and its earlier tries are forgotten
    // so it gets its full number of attempts again
    if (onlyClips && onlyClips.length && req.body?.redo) {
      const docClips: any[] = Array.isArray(doc.clips) ? doc.clips : [];
      // every clip is checked before anything is moved
      for (const n of onlyClips) {
        const clip = docClips.find((c: any) => Number(c?.clipNumber) === n);
        if (clip && isPortalClip(clip)) {
          return res.status(409).json({ ok: false, error: `El clip ${n} es una escena portal (dos placas, sin video): todavía no se rehace con este botón.` });
        }
        // nothing would be made, and what is known of the clip in the folder would be forgotten
        const waits = clip && turnWaits(doc, clip);
        if (waits) return res.status(409).json({ ok: false, error: `El clip ${n} ${waits}` });
        if (clip && job.engine !== 'FLOW_AUTO' && cameraTurnOf(clip)) {
          return res.status(409).json({ ok: false, error: `El clip ${n} es un giro de cámara: solo lo rehace el motor «Flow (automático)».` });
        }
        if (!clip || cleanFlowPrompt(clip.imagePrompt).length <= 20 || clip.isStaticBroll || (clip.brollOrigin === 'archive' && clip.archiveStatus === 'found')) {
          return res.status(409).json({ ok: false, error: `El clip ${n} no se puede rehacer en Gemini (sin prompt de imagen, B-Roll o imagen real de archivo).` });
        }
      }
      const root = deps.resolveDocFolder(doc);
      const clipsDir = root ? path.join(root, '05_Clips_Video') : '';
      const rejectDir = path.join(dir, 'rechazados', docId.replace(/[^a-zA-Z0-9_-]/g, '_'));
      for (const n of onlyClips) {
        // «Rehacer video» keeps its picture: the check of that picture stays (a picture already checked, or left for the
        // user to decide, is not checked again); «Rehacer imagen y video» starts from a new picture
        const rawHad = job.clips[String(n)];
        const clipObj = docClips.find((c: any) => Number(c?.clipNumber) === n);
        const clipKey = clipObj ? clipIdentityKey(clipObj) : '';
        const histForClip = clipKey ? job.clipHistory?.[clipKey] : undefined;
        // Permanent identity check (Skeptic R3 #3): an old record WITHOUT clipKey is NOT trusted for paid/attempt
        // identity; without verifiable identity, people clips never auto-pay Omni (route free to Vids).
        // Non-paid turn/UI metadata (`stays`, `copiedGround`, `redoPictures`, `noSheet`) stays compatible with legacy jobs.
        const samePaidIdentity = Boolean(rawHad && rawHad.clipKey && clipKey && rawHad.clipKey === clipKey);
        const unverifiedIdentity = Boolean(rawHad && !rawHad.clipKey);
        const had = rawHad && (!rawHad.clipKey || !clipKey || rawHad.clipKey === clipKey) ? rawHad : undefined;
        const paidHad = samePaidIdentity ? rawHad : undefined;
        const keptCheck = req.body?.redoImage ? undefined : had?.imageCheck;
        delete job.clips[String(n)];
        const pair = isFramePairClip(clipObj);
        const isPeople = clipObj
          ? decideClipVideoRoute({
              clip: clipObj,
              docFlowVideoEngine: doc.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER',
              references: doc.references,
            }).isPeopleClip
          : false;
        const turnedDown = had?.review || had?.redoSent?.review;
        const why = turnedDown?.verdict === 'bad' && turnedDown.summary ? turnedDown.summary : had?.video !== 'done' ? had?.redoReason : undefined;
        const onItsWay = job.engine === 'FLOW_AUTO' && !pair && !req.body?.redoImage && had?.video !== 'done' ? had?.redoSent : undefined;
        const asked =
          job.engine === 'FLOW_AUTO' || pair
            ? {
                ...(onItsWay ? { redoSent: onItsWay } : { redoAsked: true }),
                ...(req.body?.redoImage || (had?.redoPictures && had.video !== 'done') ? { redoPictures: true } : pair && had?.copiedGround ? { copiedGround: had.copiedGround } : {}),
                ...(why && !pair ? { redoReason: why } : {}),
              }
            : undefined;
        const files = clipsDir ? listDir(clipsDir) : [];
        const current = clipVideoOf(files, n);
        const prevFailedRaw = Math.max(0, Number(histForClip?.peopleFailedAttempts) || 0, Number(paidHad?.peopleFailedAttempts) || 0);
        const prevFailed =
          prevFailedRaw === 0 && paidHad?.review?.verdict === 'bad'
            ? Math.max(1, (paidHad.reviews || []).filter((r: any) => r?.verdict === 'bad').length)
            : prevFailedRaw;
        const wasUnreviewedExistingVideo = Boolean(current) && paidHad?.review?.verdict !== 'bad' && (paidHad?.video === 'done' || (!rawHad && !histForClip));
        const nextPeopleFailed = isPeople ? prevFailed + (wasUnreviewedExistingVideo ? 1 : 0) : 0;
        const prevEngine = histForClip?.lastVideoEngine || paidHad?.lastVideoEngine;
        const prevResv = histForClip?.paidAttemptReservation || paidHad?.paidAttemptReservation;
        const wasFlowOmni =
          isPeople &&
          ((prevEngine === 'FLOW_OMNI' && (paidHad?.video === 'done' || histForClip?.flowPaidFailed || paidHad?.flowPaidFailed || Boolean(paidHad?.redoSent) || Boolean(prevResv))) ||
            ((!rawHad || samePaidIdentity) && prevEngine !== 'FLOW_LOWER' && Boolean(current) && /_Clip_Flow_1080p_/i.test(current)));
        const nextFlowPaidFailed = Boolean((isPeople && unverifiedIdentity) || histForClip?.flowPaidFailed || paidHad?.flowPaidFailed || wasFlowOmni);
        const stays = !pair
          ? undefined
          : isPendingReplace(had?.replaceVideo, clipsDir, current)
            ? had?.stays
            : staleState(had, clipsDir, files, n)
              ? { review: undefined }
              : had?.review?.verdict === 'bad'
                ? undefined
                : { review: had?.review };
        const bare = had?.noSheet && !req.body?.redoImage && !(had.redoPictures && had.video !== 'done') ? { noSheet: true, note: NO_SHEET_NOTE } : undefined;
        const begun: ClipJobState = {
          n,
          ...(clipKey ? { clipKey } : {}),
          image: 'pending' as const,
          video: 'pending' as const,
          imageAttempts: 0,
          videoAttempts: 0,
          updatedAt: Date.now(),
          ...(keptCheck ? { imageCheck: keptCheck } : {}),
          ...(nextPeopleFailed > 0 ? { peopleFailedAttempts: nextPeopleFailed } : {}),
          ...(nextFlowPaidFailed ? { flowPaidFailed: true } : {}),
          ...(prevResv ? { paidAttemptReservation: prevResv } : {}),
          ...bare,
          ...asked,
        };
        if (clipObj) syncClipHistory(job, clipObj, begun);
        if (keptCheck || asked || bare || nextPeopleFailed > 0 || nextFlowPaidFailed || prevResv) job.clips[String(n)] = { ...begun, updatedAt: Date.now() };
        if (!clipsDir) continue;
        const leaving = req.body?.redoImage ? files.filter((f) => new RegExp(`^0*${n}_Imagen_Inicial_`, 'i').test(f)) : [];
        for (const f of leaving) {
          if (!moveOut(path.join(clipsDir, f), rejectDir)) {
            saveJob(job);
            return res.status(500).json({ ok: false, error: `No se pudo apartar ${f} de la carpeta.` });
          }
        }
        // 12/17/2026: the video stays in the folder (the documentary keeps pointing at it) until the new one is saved,
        // which removes it; a copy goes to «rechazados» for comparing
        for (const f of clipVideosOf(files, n)) keepCopyOut(path.join(clipsDir, f), rejectDir);
        const marker = current ? replaceMarkerFor(clipsDir, current) : undefined;
        if (marker) {
          job.clips[String(n)] = { ...begun, updatedAt: Date.now(), replaceVideo: marker, ...(stays ? { stays } : {}) };
        }
      }
      saveJob(job);
    }
    startJob(docId, { scope, fromClip, onlyClips, review });
    res.json(summary(job));
  });

  app.post('/api/gemini-prod/stop', (req: any, res: any) => {
    const docId = String(req.body?.docId || '').trim();
    const job = loadJob(docId);
    if (job.running) {
      job.stopRequested = true;
      say(job, '⏹️ Parando: termina el paso que está en marcha y se detiene.');
      // Only cancel orders strictly owned by this documentary (never cancel a concurrent short's or auxiliary orders!)
      const docTag = `doc:${docId}`;
      for (const [id, w] of Array.from(pendingOrders.entries())) {
        if (w.ownerTag !== docTag) continue;
        clearTimeout(w.timer);
        pendingOrders.delete(id);
        deps.dropGeminiOrder(id);
        w.resolve({ ok: false, error: 'Parado.' });
      }
      pumpGeminiMediaQueue();
    }
    res.json(summary(job));
  });

  // A finished MP4 of the documentary's folder, checked by Gemini against its scene (12/23/2026). The answer is the
  // verdict; it comes when Gemini has answered (some minutes). GET tells how it goes and the last verdict: a caller whose
  // connection was cut finds it there, and the review ends by itself all the same (every step has its time limit).
  // `closer`: also the second look at a turn (closeLook.ts), or only that one, whether it is switched on or not. That is how
  // its question is tried on known clips before it is trusted.
  type Closer = { only: boolean; walks?: boolean; year?: number };
  // Shared serialized FFmpeg lock for 3-panel geometry-flip strip preparation across BOTH reviewFile and geometry-flip-check
  const GEO_FLIP_MAX_IN_FLIGHT = 2;
  let geoFlipInFlight = 0;
  let geoFlipFfmpegChain: Promise<void> = Promise.resolve();
  const withGeoFlipFfmpegLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = geoFlipFfmpegChain;
    let release!: () => void;
    geoFlipFfmpegChain = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  type Answer = { status: number; body: Record<string, any> };
  const reviewFile = async (
    fr: FileReview,
    file: string,
    clip: any,
    request: string,
    closer?: Closer,
    docForRefs?: any,
    docFolderForRefs?: string,
    opts?: { checkGeometryFlip?: boolean }
  ): Promise<Answer> => {
    const work = path.join(fileReviewDir, fr.id);
    const stopped = () => Boolean(fr.cancelled);
    const failed = (status: number, error: string, more: Record<string, any> = {}) => ({ status, body: { ok: false, error, ...more } });
    const letGo = () => failed(409, fr.cancelled, { cancelled: true });
    /** one question to Gemini, with its verdict read, or why there is none */
    const ask = async (prompt: string, files: string[]): Promise<{ text: string; review: ReturnType<typeof parseReview> } | Answer> => {
      fr.step = 'gemini';
      let out: OrderOutcome = { ok: false, error: 'Gemini no contestó.' };
      for (let tries = 0; tries < 3; tries++) {
        const release = await takeReviewTurn(stopped);
        if (!release) return letGo();
        try {
          if (stopped()) return letGo();
          out = await sendOrder('REVIEW', fr.docId, prompt, files, REVIEW_TIMEOUT_MS, { fileReview: true });
        } finally {
          release();
        }
        if (out.ok) reviewSemaphore.noteSuccess();
        // (with others beside it, all slow down; one alone can be asked again at once)
        else if (isLimit(out) && fileReviews.size > 1) reviewSemaphore.noteRateLimit();
        // only a restart of the extension is asked again; a limit or a failure is told at once (never locks manual retries)
        if (out.ok || stopped() || !out.restarted) break;
        for (let i = 0; i < 30 && !stopped(); i++) await new Promise((r) => setTimeout(r, 500));
        // (a production that started meanwhile: never back in the queue behind its reviews)
        if (stopped()) return letGo();
      }
      if (stopped()) return letGo();
      if (!out.ok || !out.text) return failed(isLimit(out) ? 429 : 502, String(out.error || 'Gemini no contestó.').slice(0, 300), isLimit(out) ? { limit: true } : {});
      if (!hasVerdict(out.text)) return failed(502, 'Gemini contestó sin la línea del veredicto: lee su texto o vuelve a pedirla.', { text: out.text.slice(0, 6000) });
      return { text: out.text, review: parseReview(out.text) };
    };
    const iconOf = (verdict: string) => (verdict === 'ok' ? '✅' : verdict === 'warn' ? '⚠️' : '❌');
    const said = (r: ReturnType<typeof parseReview>) => ({ verdict: r.verdict, icon: iconOf(r.verdict), summary: r.summary, cause: r.cause });
    const low = (bin: string, args: string[], timeoutMs = 30000) => runInBackground(bin, args, timeoutMs * 5, stopped);
    try {
      const ffmpeg = deps.ffmpegPath();
      const seconds = await mp4Seconds(ffmpeg, file);
      if (stopped()) return letGo();
      if (!seconds) return failed(422, 'No se pudo leer el video: ¿está entero?');
      if (seconds > REVIEW_MAX_SECONDS) return failed(413, `El video dura ${Math.round(seconds)} s: aquí se revisan escenas de hasta ${REVIEW_MAX_SECONDS} s.`);
      const lookCloser = async (): Promise<Answer> => {
        const walks = closer?.walks ?? goesAlong(String(clip?.videoPrompt || ''));
        const p = await enlargedPieces(ffmpeg, file, path.join(work, 'lupa'), 'lupa', { seconds, feet: walks }, low);
        if (stopped()) return letGo();
        if (!p.far.length) return failed(500, 'No se pudieron sacar las ampliaciones del video.');
        const year = closer?.year ?? yearSaidMost([clip?.imagePrompt, clip?.endImagePrompt, clip?.videoPrompt]);
        const a = await ask(closeLookPrompt({ farAt: [...new Set(p.far.map((f) => f.t))], feet: p.feet.length, year, question: closeLookQuestion(dir) }), [
          ...p.far.map((f) => f.file),
          ...p.feet,
        ]);
        return 'status' in a ? a : { status: 200, body: { ok: true, ...said(a.review), text: a.text.slice(0, 12000), pieces: p.far.length + p.feet.length } };
      };
      if (closer?.only) return await lookCloser();
      fs.mkdirSync(work, { recursive: true });
      const copy = path.join(work, `escena_${pad(fr.clipNumber)}_revision.mp4`);
      const made = await runInBackground(ffmpeg, lightCopyArgs(file, copy, seconds), Math.min(30, Math.max(10, Math.ceil(seconds))) * 60 * 1000, stopped);
      if (stopped()) return letGo();
      const size = made.code === 0 && fs.existsSync(copy) ? fs.statSync(copy).size : 0;
      if (size < 5000) return failed(500, made.code === 124 ? 'La copia ligera tardó demasiado: la Mac está muy cargada.' : 'No se pudo hacer la copia ligera del video.');
      if (size > REVIEW_COPY_MAX_BYTES) return failed(500, 'La copia ligera pasó de 40 MB: no se mandó.');
      const frames = await reviewFrames(ffmpeg, copy, path.join(work, 'fotogramas'), low, { durationSec: seconds });
      if (stopped()) return letGo();
      const frameTimes = frames.flatMap((f) => f.times || [f.t]);
      let continuityRefs: Array<{ tag: string; category?: string }> | undefined;
      let reviewAttachments = [copy, ...frames.map((f) => f.file)];
      if (refCacheOn() && docForRefs) {
        const strip = await prepareClipRefStrip({
          storeRoot: refCacheRoot,
          docId: fr.docId,
          docFolder: docFolderForRefs,
          docReferences: Array.isArray(docForRefs.references) ? docForRefs.references : [],
          clip,
          outJpgPath: path.join(work, 'tira_refs.jpg'),
          ffmpegBin: ffmpeg,
        });
        if (strip.stripPath && refCacheOn()) {
          const merged = mergeStripIntoVideoReviewAttachments({
            baseFiles: reviewAttachments,
            frames,
            stripPath: strip.stripPath,
            enabled: refCacheOn(),
          });
          if (merged.stripAttached) {
            reviewAttachments = merged.files;
            continuityRefs = strip.refs;
          }
        }
      }
      const prompt = fileReviewPrompt({
        request,
        portal: isPortalClip(clip),
        turn: Boolean(cameraTurnOf(clip)),
        seconds,
        frameTimes,
        contactSheet: frames.some((f) => f.contactSheet),
        continuityRefs,
      });
      const a = await ask(prompt, reviewAttachments);
      if ('status' in a) return a;
      const { review } = a;
      const body: Record<string, any> = {
        ok: true,
        ...said(review),
        ...(review.fix ? { fix: review.fix } : {}),
        objects: review.objects,
        people: review.people,
        text: a.text.slice(0, 12000),
        seconds: Math.round(seconds * 100) / 100,
        copyMb: Math.round(size / 1e5) / 10,
        frames: frameTimes.length,
      };
      if (review.verdict !== 'bad' && cameraTurnOf(clip) && (closer || closeLookIsOn())) {
        const near = await lookCloser();
        if (stopped()) return letGo();
        body.closer = near.body;
        // the worst of the two verdicts, with its own words; without an answer the first one stands
        if (near.body.verdict === 'bad' || (near.body.verdict === 'warn' && review.verdict === 'ok')) {
          const { verdict, icon, summary, cause } = near.body;
          Object.assign(body, { verdict, icon, summary, cause });
        }
      }
      // Advisory-only (AVISO, 0 cr, HELIUM MEDIUM via global 5 s spacer) 3-panel 3D topology check for single shots.
      // Fully isolated in try/catch so any failure preserves the primary review verdict and records «geometría sin comprobar».
      if (
        !stopped() &&
        body.verdict !== 'bad' &&
        seconds >= GEOMETRY_FLIP_MIN_SECONDS &&
        seconds <= GEOMETRY_FLIP_MAX_SECONDS &&
        shouldCheckGeometryFlip(request, {
          cameraTurn: Boolean(cameraTurnOf(clip)),
          force: opts?.checkGeometryFlip === true,
        })
      ) {
        const setUncheckedGeo = (errMsg: string) => {
          const cleanErr = String(errMsg || 'comprobador no disponible').slice(0, 180);
          const warnLine = `AVISO (geometría sin comprobar): ${cleanErr}.`;
          body.geometryFlip = {
            ok: false,
            mode: 'warn-only',
            blocked: false,
            flagged: false,
            verdict: 'unknown',
            detail: '',
            warnings: [warnLine],
            error: cleanErr,
          };
          body.geometryFlipWarnings = [warnLine];
        };
        try {
          const stripOut = path.join(work, 'tira_topologia.jpg');
          const stripRes = await withGeoFlipFfmpegLock(async () => {
            if (stopped()) return { ok: false, skipped: true, reason: 'cancelled', error: 'Cancelado.' };
            return createGeometryFlipStrip(ffmpeg, copy, stripOut, seconds, { shouldStop: stopped });
          });
          if (stopped()) return letGo();
          if (!stripRes.ok || !stripRes.stripPath) {
            setUncheckedGeo(stripRes.error || 'no se pudo generar la tira de topología');
          } else {
            const releaseGeo = await takeReviewTurn(stopped);
            if (!releaseGeo) return letGo();
            let geoOut: OrderOutcome = { ok: false, error: 'Gemini no contestó.' };
            try {
              if (stopped()) return letGo();
              geoOut = await sendOrder(
                'REVIEW',
                fr.docId,
                buildGeometryFlipPrompt({ clipLabel: `Clip ${fr.clipNumber}`, timestamps: stripRes.timestamps }),
                [stripRes.stripPath],
                REVIEW_TIMEOUT_MS,
                {
                  fileReview: true,
                  preferredModel: 'HELIUM',
                  thinkingLevel: 'MEDIUM',
                  enableHighModel: false,
                  enableArgonLow: false,
                  enableCarbonLow: false,
                },
                stopped
              );
            } finally {
              releaseGeo();
            }
            if (geoOut.ok) reviewSemaphore.noteSuccess();
            else if (isLimit(geoOut) && fileReviews.size > 1) reviewSemaphore.noteRateLimit();
            if (stopped()) return letGo();
            if (geoOut.ok && geoOut.text) {
              const parsedGeo = parseGeometryFlipAnswer(geoOut.text);
              body.geometryFlip = {
                ...parsedGeo,
                timestamps: stripRes.timestamps,
              };
              if (parsedGeo.warnings.length) {
                body.geometryFlipWarnings = parsedGeo.warnings;
              }
            } else {
              setUncheckedGeo(String(geoOut.error || 'Gemini no contestó'));
            }
          }
        } catch (geoErr: any) {
          if (stopped()) return letGo();
          setUncheckedGeo(String(geoErr?.message || geoErr || 'error inesperado'));
        }
      }
      return { status: 200, body };
    } catch (e: any) {
      return stopped() ? letGo() : failed(500, `No se pudo revisar el archivo (${String(e?.message || e).slice(0, 160)}).`);
    } finally {
      try {
        fs.rmSync(work, { recursive: true, force: true });
      } catch {}
    }
  };
  const localOnly = (req: any, res: any): boolean => {
    if (deps.isLocalCaller?.(req) === true) return true;
    res.status(403).json({ ok: false, error: 'Esto solo se pide desde la propia Mac.' });
    return false;
  };
  app.post('/api/gemini-prod/review-file', async (req: any, res: any) => {
    if (!localOnly(req, res)) return;
    const docId = String(req.body?.docId || '').trim();
    const n = Number(req.body?.clipNumber);
    if (!docId || !Number.isInteger(n) || n <= 0) return res.status(400).json({ ok: false, error: 'Faltan docId o clipNumber.' });
    if (activeDocId || anyPovActive()) {
      return res.status(409).json({ ok: false, error: 'Hay una producción automática usando Gemini: pide la revisión cuando termine.' });
    }
    if (fileReviews.size >= FILE_REVIEWS_AT_ONCE) {
      return res.status(409).json({ ok: false, busy: true, error: `Ya se están revisando ${fileReviews.size} archivos, y van ${FILE_REVIEWS_AT_ONCE} a la vez como mucho.` });
    }
    let doc: any = null;
    try {
      doc = peekDoc(docId);
    } catch {
      return res.status(500).json({ ok: false, error: 'No se pudo leer el documental.' });
    }
    if (!doc) return res.status(404).json({ ok: false, error: 'No se encontró el documental.' });
    const sameNumber = (Array.isArray(doc.clips) ? doc.clips : []).filter((c: any) => Number(c?.clipNumber) === n);
    if (!sameNumber.length) return res.status(404).json({ ok: false, error: `Ese documental no tiene el clip ${n}.` });
    if (sameNumber.length > 1) return res.status(409).json({ ok: false, error: `Hay ${sameNumber.length} clips con el número ${n}: no se sabe con cuál comparar el video.` });
    const clip = sameNumber[0];
    const request = sceneRequestOf(clip, cleanFlowPrompt);
    if (!request) return res.status(409).json({ ok: false, error: `El clip ${n} no tiene prompt con el que comparar el video.` });
    let root = '';
    try {
      root = deps.resolveDocFolder(doc);
    } catch {}
    const chk = checkReviewFile(root, req.body?.file);
    if (!chk.ok) return res.status(chk.status).json({ ok: false, error: chk.why });
    const fileMark = () => {
      try {
        const st = fs.statSync(chk.file);
        return `${st.size}-${Math.round(st.mtimeMs)}`;
      } catch {
        return '';
      }
    };
    const mark = fileMark();
    if ([...fileReviews].some((f) => f.docId === docId && f.clipNumber === n && f.fileName === path.basename(chk.file))) {
      return res.status(409).json({ ok: false, error: `Ese archivo del clip ${n} ya se está revisando.` });
    }
    // («closer»: true or «only»; «walks» and «year» tell what the scene does not say)
    const near = req.body?.closer;
    const year = Number(req.body?.year);
    const closer: Closer | undefined =
      near === true || near === 'only'
        ? { only: near === 'only', walks: typeof req.body?.walks === 'boolean' ? req.body.walks : undefined, year: Number.isInteger(year) && year > 0 && year < 2100 ? year : undefined }
        : undefined;

    const fr: FileReview = {
      id: `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      docId,
      clipNumber: n,
      fileName: path.basename(chk.file),
      step: 'copia',
      startedAt: Date.now(),
      cancelled: '',
    };
    fileReviews.add(fr);
    const clock = () => new Date().toLocaleTimeString('en-GB', { hour12: false, timeZone: 'America/New_York' });
    console.log(`[GeminiProd] ${clock()} ${docId}: 🔍 revisión de un archivo del clip ${n} (${fr.fileName})`);
    let out: { status: number; body: Record<string, any> };
    try {
      out = await reviewFile(fr, chk.file, clip, request, closer, doc, root, {
        checkGeometryFlip: req.body?.checkGeometryFlip === true,
      });
    } finally {
      fr.step = 'terminada';
      fileReviews.delete(fr);
    }
    // The verdict is of the file that was there: another one put in its place meanwhile has none
    if (out.body.ok && fileMark() !== mark) out = { status: 409, body: { ok: false, changed: true, error: 'El archivo cambió mientras se revisaba: vuelve a pedirla.' } };
    const body = { ...out.body, docId, clipNumber: n, fileName: fr.fileName, fileMark: mark, tookMs: Date.now() - fr.startedAt };
    lastFileReviews.unshift({ ...body, at: Date.now() });
    lastFileReviews.length = Math.min(lastFileReviews.length, 200);
    console.log(`[GeminiProd] ${clock()} ${docId}: ${out.body.ok ? `${out.body.icon} archivo del clip ${n}: ${String(out.body.summary).slice(0, 220)}` : `⚠️ archivo del clip ${n} sin revisar: ${out.body.error}`}`);
    res.status(out.status).json(body);
  });
  app.get('/api/gemini-prod/review-file', (req: any, res: any) => {
    if (!localOnly(req, res)) return;
    const running = [...fileReviews].map((f) => ({ docId: f.docId, clipNumber: f.clipNumber, fileName: f.fileName, step: f.step, startedAt: f.startedAt }));
    res.json({
      ok: true,
      running: running[0] || null,
      runningAll: running,
      atOnce: FILE_REVIEWS_AT_ONCE,
      last: lastFileReviews[0] || null,
      recent: lastFileReviews,
    });
  });

  // Video Auditor direct-local route (12/27/2026): runs audit prompts through :4200 + Chrome extension in a background
  // tab (zero raw CDP WebSockets to :9222, zero permission prompts), sharing takeReviewTurn & busyReason.
  app.post('/api/gemini-prod/audit-prompt', async (req: any, res: any) => {
    if (deps.isDirectLocalRequest?.(req) !== true) {
      return res.status(403).json({ ok: false, error: 'Solo peticiones locales directas desde la Mac.' });
    }
    const prompt = String(req.body?.prompt || '').trim();
    if (!prompt || prompt.length > 100_000) {
      return res.status(400).json({ ok: false, error: 'Falta prompt válido (1–100000 caracteres).' });
    }
    const rawLevel = req.body?.thinkingLevel === undefined || req.body?.thinkingLevel === '' ? 'MEDIUM' : String(req.body.thinkingLevel).trim().toUpperCase();
    if (rawLevel !== 'LOW' && rawLevel !== 'MEDIUM' && rawLevel !== 'HIGH') {
      return res.status(400).json({ ok: false, error: 'thinkingLevel debe ser LOW, MEDIUM o HIGH.' });
    }
    const thinkingLevel = rawLevel as 'LOW' | 'MEDIUM' | 'HIGH';
    const attachCheck = validateAuditAttachPaths(
      req.body?.attachPaths,
      deps.auditAttachRoots && deps.auditAttachRoots.length ? deps.auditAttachRoots : defaultAuditAttachRoots()
    );
    if (!attachCheck.ok || !attachCheck.paths) {
      return res.status(400).json({ ok: false, error: attachCheck.error || 'attachPaths inválido.' });
    }
    // Hoja 1 (12/29/2026): Gemini web audits do not 409 while trailer scenes run in Vids/Flow.
    if (activeDocId) {
      return res.status(409).json({ ok: false, busy: true, error: 'Hay una producción automática usando Gemini: vuelve a intentarlo cuando termine.' });
    }
    const externalBusy = deps.externalGeminiBusyReason?.() || '';
    if (externalBusy) {
      return res.status(409).json({ ok: false, busy: true, error: `Gemini web está ocupado (${externalBusy}): vuelve a intentarlo cuando quede libre.` });
    }

    const startedAt = Date.now();
    const auditReqId = `audit-${startedAt}-${crypto.randomBytes(4).toString('hex')}`;
    let clientAborted = false;
    const stopped = () => clientAborted || Boolean(activeDocId);
    res.on?.('close', () => {
      if (res.writableEnded) return;
      clientAborted = true;
      for (const [id, w] of Array.from(pendingOrders.entries())) {
        if (w.auditReqId === auditReqId) settle(id, { ok: false, error: 'Cliente desconectado.' });
      }
    });

    let out: OrderOutcome = { ok: false, error: 'Gemini no contestó.' };
    for (let tries = 0; tries < 2; tries++) {
      const release = await takeReviewTurn(stopped);
      if (!release) {
        if (clientAborted) return;
        return res.status(409).json({ ok: false, busy: true, error: 'Se inició una producción automática antes de enviar la auditoría.', tookMs: Date.now() - startedAt });
      }
      try {
        if (stopped()) {
          if (clientAborted) return;
          return res.status(409).json({ ok: false, busy: true, error: 'Se inició una producción automática antes de enviar la auditoría.', tookMs: Date.now() - startedAt });
        }
        out = await sendOrder('REVIEW', '', prompt, attachCheck.paths, REVIEW_TIMEOUT_MS, {
          preferredModel: 'HELIUM',
          thinkingLevel,
          enableHighModel: thinkingLevel === 'HIGH',
          enableArgonLow: false,
          enableCarbonLow: false,
          parallelNewTab: true,
          focusTab: false,
          closeTabAfterAnswer: true,
          auditPrompt: true,
          auditReqId,
        });
      } finally {
        release();
      }
      if (out.ok) reviewSemaphore.noteSuccess();
      else if (isLimit(out)) reviewSemaphore.noteRateLimit();
      if (out.ok || stopped() || !out.restarted) break;
      for (let i = 0; i < 20 && !stopped(); i++) await new Promise((r) => setTimeout(r, 500));
    }

    if (clientAborted) return;
    const tookMs = Date.now() - startedAt;
    if (!out.ok || !out.text) {
      const status = isLimit(out) ? 429 : 502;
      return res.status(status).json({
        ok: false,
        ...(isLimit(out) ? { limit: true } : {}),
        error: String(out.error || 'Gemini no contestó.').slice(0, 300),
        tookMs,
      });
    }
    return res.status(200).json({
      ok: true,
      text: out.text,
      model: 'HELIUM',
      thinkingLevel,
      attachedCount: attachCheck.paths.length,
      tookMs,
    });
  });

  // Pre-animation 7-point check (paso1-antes, 12/27/2026): strictly direct-local and warning-only (`blocked: false`).
  app.post('/api/gemini-prod/pre-animate-check', async (req: any, res: any) => {
    if (deps.isDirectLocalRequest?.(req) !== true) {
      return res.status(403).json({ ok: false, error: 'Solo peticiones locales directas desde la Mac.' });
    }
    const imagePath = String(req.body?.imagePath || '').trim();
    if (!imagePath) {
      return res.status(400).json({ ok: false, error: 'Falta imagePath.' });
    }
    const prevClipPath = String(req.body?.prevClipPath || '').trim();
    const roots = deps.auditAttachRoots && deps.auditAttachRoots.length ? deps.auditAttachRoots : defaultAuditAttachRoots();
    const pathCheck = validateAuditAttachPaths(prevClipPath ? [imagePath, prevClipPath] : [imagePath], roots);
    if (!pathCheck.ok || !pathCheck.paths) {
      return res.status(400).json({ ok: false, error: pathCheck.error || 'Ruta de imagen o clip inválida.' });
    }
    if (activeDocId || anyPovActive()) {
      return res.status(409).json({ ok: false, busy: true, error: 'Hay una producción automática usando Gemini: vuelve a intentarlo cuando termine.' });
    }
    const externalBusy = deps.externalGeminiBusyReason?.() || '';
    if (externalBusy) {
      return res.status(409).json({ ok: false, busy: true, error: `Gemini web está ocupado (${externalBusy}): vuelve a intentarlo cuando quede libre.` });
    }

    const startedAt = Date.now();
    const auditReqId = `preanim-${startedAt}-${crypto.randomBytes(4).toString('hex')}`;
    let clientAborted = false;
    const stopped = () => clientAborted || Boolean(activeDocId || anyPovActive());
    res.on?.('close', () => {
      if (res.writableEnded) return;
      clientAborted = true;
      for (const [id, w] of Array.from(pendingOrders.entries())) {
        if (w.auditReqId === auditReqId) settle(id, { ok: false, error: 'Cliente desconectado.' });
      }
    });

    let tmpDir = '';
    try {
      const checkedImage = pathCheck.paths[0];
      const checkedPrev = pathCheck.paths[1] || '';
      let nbFile: string | null = null;
      if (checkedPrev) {
        try {
          tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-preanim-'));
          nbFile = await extractPrevClipLastFrame(checkedPrev, path.join(tmpDir, 'clip_anterior.jpg'), deps.ffmpegPath());
        } catch {
          nbFile = null;
        }
      }
      const attach = nbFile ? [checkedImage, nbFile] : [checkedImage];
      const videoPrompt = String(req.body?.videoPrompt || '');
      const imagePrompt = String(req.body?.imagePrompt || '');
      const narration = String(req.body?.narration || '');
      const prompt = buildPreAnimateImagePrompt({
        videoPrompt,
        imagePrompt,
        narration,
        hasPrevFrame: Boolean(nbFile),
      });

      let out: OrderOutcome = { ok: false, error: 'Gemini no contestó.' };
      const release = await takeReviewTurn(stopped);
      if (!release) {
        if (clientAborted) return;
        return res.status(409).json({ ok: false, busy: true, error: 'Se inició una producción automática antes de enviar el aviso.', ms: Date.now() - startedAt });
      }
      try {
        if (stopped()) {
          if (clientAborted) return;
          return res.status(409).json({ ok: false, busy: true, error: 'Se inició una producción automática antes de enviar el aviso.', ms: Date.now() - startedAt });
        }
        out = await sendOrder('REVIEW', '', prompt, attach, REVIEW_TIMEOUT_MS, {
          preferredModel: 'HELIUM',
          thinkingLevel: 'MEDIUM',
          enableHighModel: false,
          enableArgonLow: false,
          enableCarbonLow: false,
          parallelNewTab: true,
          focusTab: false,
          closeTabAfterAnswer: true,
          auditPrompt: true,
          auditReqId,
        });
      } finally {
        release();
      }
      if (out.ok) reviewSemaphore.noteSuccess();
      else if (isLimit(out)) reviewSemaphore.noteRateLimit();
      if (clientAborted) return;
      const ms = Date.now() - startedAt;
      if (!out.ok || !out.text) {
        return res.status(isLimit(out) ? 429 : 502).json({
          ok: false,
          mode: 'warn-only',
          blocked: false,
          ...(isLimit(out) ? { limit: true } : {}),
          error: String(out.error || 'Gemini no contestó.').slice(0, 300),
          ms,
        });
      }
      const result = buildNonBlockingPreAnimateResult(out.text, {
        hasPrevFrame: Boolean(nbFile),
        file: path.basename(checkedImage),
        hash: computePreAnimateFingerprint({
          imageHash: fileStatSig(checkedImage),
          videoPrompt,
          imagePrompt,
          narration,
          prevClipHash: checkedPrev ? fileStatSig(checkedPrev) : '',
        }),
        imageHash: fileStatSig(checkedImage),
        ms,
      });
      return res.status(200).json({ ok: true, ...result });
    } finally {
      if (tmpDir) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      }
    }
  });

  // Standalone local advisory-only (AVISO, 0 cr, HELIUM MEDIUM via global 5 s spacer) 3-panel 3D topology check
  // for any single-shot MP4 clip (Viral Clips, Format Explorer, Trailers, or Documentaries).
  // Uses shared `withGeoFlipFfmpegLock` and copies from the verified open file descriptor to prevent TOCTOU swaps.
  app.post('/api/gemini-prod/geometry-flip-check', async (req: any, res: any) => {
    if (deps.isDirectLocalRequest?.(req) !== true) {
      return res.status(403).json({ ok: false, error: 'Solo peticiones locales directas desde la Mac.' });
    }
    if (geoFlipInFlight >= GEO_FLIP_MAX_IN_FLIGHT) {
      return res.status(429).json({
        ok: false,
        busy: true,
        error: `Ya hay ${geoFlipInFlight} comprobaciones de topología en curso: espera a que terminen.`,
      });
    }
    const videoPath = String(req.body?.videoPath || '').trim();
    if (!videoPath) {
      return res.status(400).json({ ok: false, error: 'Falta videoPath.' });
    }
    if (!/\.mp4$/i.test(videoPath)) {
      return res.status(400).json({ ok: false, error: 'Solo se revisan archivos .mp4.' });
    }
    const roots = deps.auditAttachRoots && deps.auditAttachRoots.length ? deps.auditAttachRoots : defaultAuditAttachRoots();
    const initialPathCheck = validateAuditAttachPaths([videoPath], roots);
    if (!initialPathCheck.ok || !initialPathCheck.paths || !initialPathCheck.paths[0]) {
      return res.status(400).json({ ok: false, error: initialPathCheck.error || 'Ruta de video inválida.' });
    }
    const checkedBaseName = path.basename(initialPathCheck.paths[0]);

    if (activeDocId || anyPovActive()) {
      return res.status(409).json({ ok: false, busy: true, error: 'Hay una producción automática usando Gemini: vuelve a intentarlo cuando termine.' });
    }
    const externalBusy = deps.externalGeminiBusyReason?.() || '';
    if (externalBusy) {
      return res.status(409).json({ ok: false, busy: true, error: `Gemini web está ocupado (${externalBusy}): vuelve a intentarlo cuando quede libre.` });
    }

    geoFlipInFlight += 1;
    const startedAt = Date.now();
    const auditReqId = `geoflip-${startedAt}-${crypto.randomBytes(4).toString('hex')}`;
    let clientAborted = false;
    const stopped = () => clientAborted || Boolean(activeDocId || anyPovActive());
    res.on?.('close', () => {
      if (res.writableEnded) return;
      clientAborted = true;
      for (const [id, w] of Array.from(pendingOrders.entries())) {
        if (w.auditReqId === auditReqId) settle(id, { ok: false, error: 'Cliente desconectado.' });
      }
    });

    const replyIfStopped = (): boolean => {
      if (!stopped()) return false;
      if (!clientAborted && !res.writableEnded) {
        res.status(409).json({
          ok: false,
          busy: true,
          error: 'Se inició una producción automática antes de terminar el aviso.',
          ms: Date.now() - startedAt,
        });
      }
      return true;
    };

    let tmpDir = '';
    try {
      const ffmpeg = deps.ffmpegPath();
      const prep = await withGeoFlipFfmpegLock(async () => {
        if (stopped()) return { aborted: true as const };
        // Re-validate path inside the FFmpeg lock and open with O_NOFOLLOW, then snapshot from the verified fd to tmpDir.
        const lockedPathCheck = validateAuditAttachPaths([videoPath], roots);
        if (!lockedPathCheck.ok || !lockedPathCheck.paths || !lockedPathCheck.paths[0]) {
          return { invalid: true as const, status: 400, error: lockedPathCheck.error || 'Ruta de video inválida.' };
        }
        const verifiedPath = lockedPathCheck.paths[0];
        let srcHandle: fs.promises.FileHandle | null = null;
        let outHandle: fs.promises.FileHandle | null = null;
        let snapshotVideo = '';
        try {
          const openFlags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
          srcHandle = await fs.promises.open(verifiedPath, openFlags);
          const st = await srcHandle.stat();
          if (!st.isFile() || st.size < 20_000) {
            return { invalid: true as const, status: 400, error: 'El archivo de video está vacío o no es válido.' };
          }
          if (st.size > REVIEW_SOURCE_MAX_BYTES) {
            return { invalid: true as const, status: 413, error: 'El archivo de video es demasiado grande.' };
          }
          if (st.blocks === 0) {
            return { invalid: true as const, status: 409, error: 'El video está en iCloud sin descargar: ábrelo una vez en el Finder y vuelve a pedirlo.' };
          }
          const head = Buffer.alloc(12);
          const headRead = await srcHandle.read(head, 0, 12, 0);
          if (headRead.bytesRead < 12 || head.toString('latin1', 4, 8) !== 'ftyp') {
            return { invalid: true as const, status: 400, error: 'Eso no es un MP4 válido.' };
          }
          tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hm-geoflip-'));
          snapshotVideo = path.join(tmpDir, 'input.mp4');
          outHandle = await fs.promises.open(snapshotVideo, 'w', 0o600);
          const buf = Buffer.alloc(1024 * 1024);
          let pos = 0;
          while (pos < st.size) {
            if (stopped()) return { aborted: true as const };
            const { bytesRead } = await srcHandle.read(buf, 0, Math.min(buf.length, st.size - pos), pos);
            if (bytesRead <= 0) break;
            let writtenTotal = 0;
            while (writtenTotal < bytesRead) {
              if (stopped()) return { aborted: true as const };
              const { bytesWritten } = await outHandle.write(buf, writtenTotal, bytesRead - writtenTotal, pos + writtenTotal);
              if (bytesWritten <= 0) {
                return { invalid: true as const, status: 500, error: 'Error al preparar la copia temporal del video.' };
              }
              writtenTotal += bytesWritten;
            }
            pos += bytesRead;
          }
          const stAfter = await srcHandle.stat();
          if (pos !== st.size || stAfter.size !== st.size || stAfter.mtimeMs !== st.mtimeMs) {
            return { invalid: true as const, status: 409, error: 'El video cambió o quedó incompleto mientras se preparaba.' };
          }
        } catch {
          return { invalid: true as const, status: 400, error: 'No se pudo leer el archivo de video.' };
        } finally {
          if (outHandle) {
            try {
              await outHandle.close();
            } catch {}
          }
          if (srcHandle) {
            try {
              await srcHandle.close();
            } catch {}
          }
        }
        if (stopped()) return { aborted: true as const };
        const seconds = await mp4Seconds(ffmpeg, snapshotVideo);
        if (stopped()) return { aborted: true as const };
        if (!seconds) return { badDuration: true as const };
        if (seconds < GEOMETRY_FLIP_MIN_SECONDS || seconds > GEOMETRY_FLIP_MAX_SECONDS) {
          return { outOfRange: true as const, seconds };
        }
        const stripPath = path.join(tmpDir, 'tira_topologia.jpg');
        const stripRes = await createGeometryFlipStrip(ffmpeg, snapshotVideo, stripPath, seconds, { shouldStop: stopped });
        try {
          fs.rmSync(snapshotVideo, { force: true });
        } catch {}
        if (stopped()) return { aborted: true as const };
        return { seconds, stripRes };
      });
      if (replyIfStopped() || 'aborted' in prep) {
        replyIfStopped();
        return;
      }
      if ('invalid' in prep) {
        return res.status(prep.status).json({ ok: false, error: prep.error });
      }
      if ('badDuration' in prep) {
        return res.status(422).json({ ok: false, mode: 'warn-only', blocked: false, error: 'No se pudo leer la duración del video.' });
      }
      if ('outOfRange' in prep) {
        return res.status(200).json({
          ok: true,
          skipped: true,
          mode: 'warn-only',
          blocked: false,
          flagged: false,
          verdict: 'unknown',
          reason: 'duration_out_of_range',
          seconds: Number(prep.seconds.toFixed(2)),
          file: checkedBaseName,
          warnings: [],
          ms: Date.now() - startedAt,
        });
      }
      const { seconds, stripRes } = prep;
      if (!stripRes.ok || !stripRes.stripPath) {
        return res.status(500).json({
          ok: false,
          mode: 'warn-only',
          blocked: false,
          error: stripRes.error || 'No se pudo generar la tira de topología.',
          ms: Date.now() - startedAt,
        });
      }

      const clipLabel = String(req.body?.clipLabel || checkedBaseName).trim();
      const prompt = buildGeometryFlipPrompt({ clipLabel, timestamps: stripRes.timestamps });

      let out: OrderOutcome = { ok: false, error: 'Gemini no contestó.' };
      const release = await takeReviewTurn(stopped);
      if (!release) {
        if (clientAborted) return;
        return res.status(409).json({ ok: false, busy: true, error: 'Se inició una producción automática antes de enviar el aviso.', ms: Date.now() - startedAt });
      }
      try {
        if (replyIfStopped()) return;
        out = await sendOrder(
          'REVIEW',
          '',
          prompt,
          [stripRes.stripPath],
          REVIEW_TIMEOUT_MS,
          {
            preferredModel: 'HELIUM',
            thinkingLevel: 'MEDIUM',
            enableHighModel: false,
            enableArgonLow: false,
            enableCarbonLow: false,
            parallelNewTab: true,
            focusTab: false,
            closeTabAfterAnswer: true,
            auditPrompt: true,
            auditReqId,
          },
          stopped
        );
      } finally {
        release();
      }
      if (out.ok) reviewSemaphore.noteSuccess();
      else if (isLimit(out)) reviewSemaphore.noteRateLimit();
      if (replyIfStopped()) return;
      const ms = Date.now() - startedAt;
      if (!out.ok || !out.text) {
        return res.status(isLimit(out) ? 429 : 502).json({
          ok: false,
          mode: 'warn-only',
          blocked: false,
          ...(isLimit(out) ? { limit: true } : {}),
          error: String(out.error || 'Gemini no contestó.').slice(0, 300),
          ms,
        });
      }
      const parsed = parseGeometryFlipAnswer(out.text);
      return res.status(200).json({
        ...parsed,
        timestamps: stripRes.timestamps,
        seconds: Number(seconds.toFixed(2)),
        file: checkedBaseName,
        ms,
      });
    } finally {
      geoFlipInFlight = Math.max(0, geoFlipInFlight - 1);
      if (tmpDir) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      }
    }
  });

  // The extension hands over an image or a video made by Gemini (or says why there is none)
  // Skeptic R2 #1: fast local check so extension workers verify an order wasn't cancelled before retrying or clicking Generate.
  app.get('/api/gemini-prod/order-alive', (req: any, res: any) => {
    if (deps.isLocalCaller && !deps.isLocalCaller(req)) {
      return res.status(403).json({ ok: false, error: 'Solo peticiones locales desde la Mac.' });
    }
    const commandId = String(req.query?.commandId || '').trim();
    if (!commandId) return res.status(400).json({ ok: false, alive: false, error: 'Falta commandId.' });
    return res.json({ ok: true, alive: pendingOrders.has(commandId) });
  });

  app.post('/api/gemini-prod/order-result', (req: any, res: any) => {
    const commandId = String(req.body?.commandId || '').trim();
    const ok = req.body?.ok === true;
    const dataUrl = String(req.body?.dataUrl || '');
    const error = String(req.body?.error || '').trim();
    // a Vids document made for a clip whose wait already ended: kept for the next clips all the same
    const lateDoc = String(req.body?.vidsDocUrl || '');
    const lateDocId = String(req.body?.docId || '').trim();
    if (lateDocId && /^https:\/\/docs\.google\.com\/videos\/d\/[\w-]{20,}/.test(lateDoc) && !pendingOrders.has(commandId)) {
      const j = loadJob(lateDocId);
      if (!j.vidsDocUrl) {
        j.vidsDocUrl = lateDoc;
        saveJob(j);
      }
    }
    const handled = settle(commandId, {
      ok: ok && /^data:(image|video)\//.test(dataUrl),
      dataUrl: ok ? dataUrl : '',
      error: ok ? (/^data:(image|video)\//.test(dataUrl) ? '' : 'Llegó un archivo vacío.') : error || 'Gemini no lo hizo.',
      limit: req.body?.rateLimited === true || LIMIT_RE.test(error),
      contentRefused: !ok && req.body?.contentRefused === true,
      vidsDocUrl: /^https:\/\/docs\.google\.com\/videos\/d\/[\w-]{20,}/.test(String(req.body?.vidsDocUrl || '')) ? String(req.body.vidsDocUrl) : '',
    });
    res.json({ ok: handled });
  });

  // ---------------------------------------------------------------- «Tú estás ahí» (Tráiler 3, 12/18/2026)
  // Its own first-person shots: one reference picture of the person's hands and clothes, then for each shot its
  // opening frame (made in Gemini with the reference attached) and its video (Vids with the exact length the montage
  // needs, or Gemini), each one reviewed with frames. A shot that is still wrong after 3 tries stops the whole run.
  interface DiskPathIdentity {
    key: string;
    devIno: string;
  }
  const canonicalDiskIdentity = (rawPath: string): DiskPathIdentity => {
    const abs = path.resolve(rawPath);
    let real = abs;
    const tail: string[] = [];
    let cur = abs;
    for (let depth = 0; depth < 64; depth += 1) {
      try {
        const resolved = fs.realpathSync.native(cur);
        real = tail.length ? path.join(resolved, ...tail.reverse()) : resolved;
        break;
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        tail.push(path.basename(cur));
        cur = parent;
      }
    }
    let devIno = '';
    try {
      const st = fs.statSync(abs);
      devIno = `${st.dev}:${st.ino}`;
    } catch {}
    const key = process.platform === 'darwin' || process.platform === 'win32' ? real.toLowerCase() : real;
    return { key, devIno };
  };
  const sameDiskIdentity = (a: DiskPathIdentity, b: DiskPathIdentity): boolean =>
    a.key === b.key || Boolean(a.devIno && b.devIno && a.devIno === b.devIno);

  type PovEngineLane = 'FLOW' | 'VIDS' | 'GEMINI';
  interface PovActiveEntry {
    tid: string;
    docId: string;
    docTitle: string;
    outDirId: DiskPathIdentity;
    stateFileId: DiskPathIdentity;
  }
  const povActiveByEngine = new Map<PovEngineLane, PovActiveEntry>();
  const activeVidsLaneOwnerGroup = new Map<string, string>();
  const anyPovActive = (): boolean => povActiveByEngine.size > 0;
  const firstPovActiveTid = (): string => povActiveByEngine.values().next().value?.tid || '';
  const isPovTidActive = (tid: string): boolean => {
    for (const entry of povActiveByEngine.values()) {
      if (entry.tid === tid) return true;
    }
    return false;
  };
  const allActivePovAllowParallelDoc = (): boolean => {
    for (const entry of povActiveByEngine.values()) {
      if (!canRunParallelDocAndShort(entry.docId, entry.docTitle)) return false;
    }
    return true;
  };
  const normalizePovEngineLane = (spec: Pick<PovRunSpec, 'engine' | 'own'>): PovEngineLane => {
    if (!spec.own) return spec.engine === 'VIDS' ? 'VIDS' : 'GEMINI';
    if (spec.engine === 'FLOW') return 'FLOW';
    if (spec.engine === 'VIDS') return 'VIDS';
    return 'GEMINI';
  };
  const tryAcquireVidsLane = (
    owner: string,
    opts: { ignorePovActive?: boolean; isAlive?: () => boolean; groupKey?: string } = {}
  ): { ok: boolean; busyReason: string; release: () => void } => {
    const noop = () => {};
    const limit = vidsConcurrencyNow();
    const incomingGroup = String(opts.groupKey || owner);
    let pendingVidsCount = 0;
    for (const w of pendingOrders.values()) {
      if (w.kind === 'VIDS') pendingVidsCount += 1;
    }
    const localInUse = Math.max(activeVidsLaneOwners.size, pendingVidsCount);
    if (activeVidsLaneOwners.has(owner)) {
      return { ok: false, busyReason: `ya hay otro pedido activo en Google Vids (${owner})`, release: noop };
    }
    // Skeptic #1 (pov-3lanes): parallel Vids slots (2->3) are allowed ONLY within the SAME short/group.
    // Two distinct shorts (e.g. a VIDS short and a FLOW short's hasPeople shot) must NEVER run simultaneously in Vids.
    for (const [, existingGroup] of activeVidsLaneOwnerGroup.entries()) {
      if (existingGroup !== incomingGroup) {
        return {
          ok: false,
          busyReason: `Google Vids está ocupado por otra pieza (${existingGroup})`,
          release: noop,
        };
      }
    }
    if (localInUse >= limit) {
      const holders = [...activeVidsLaneOwners].join(', ');
      return {
        ok: false,
        busyReason:
          limit === 1
            ? holders
              ? `ya hay otro pedido activo en Google Vids (${holders})`
              : 'ya hay un clip en marcha en Google Vids'
            : `Google Vids al tope (${localInUse}/${limit}${holders ? `: ${holders}` : ''})`,
        release: noop,
      };
    }
    const parallelVidsAllowed =
      Boolean(activeDocId && anyPovActive()) &&
      (parallelSessionActive ||
        (canRunParallelDocAndShort(activeDocId, activeDocTitle) &&
          allActivePovAllowParallelDoc()));
    if (!opts.ignorePovActive && anyPovActive() && !parallelVidsAllowed && limit <= 1) {
      return { ok: false, busyReason: 'un tráiler está usando Vids', release: noop };
    }
    let extRelease: (() => void) | undefined;
    if (deps.acquireVidsLane) {
      const acquired = deps.acquireVidsLane(owner, { isAlive: opts.isAlive });
      if (!acquired.ok) return { ok: false, busyReason: acquired.busyReason || 'hay otro pedido activo en Google Vids', release: noop };
      extRelease = acquired.release;
    } else {
      const extBusy = deps.externalVidsBusyReason?.() || '';
      if (extBusy) return { ok: false, busyReason: extBusy, release: noop };
    }
    activeVidsLaneOwners.add(owner);
    activeVidsLaneOwnerGroup.set(owner, incomingGroup);
    let released = false;
    return {
      ok: true,
      busyReason: '',
      release: () => {
        if (released) return;
        released = true;
        activeVidsLaneOwners.delete(owner);
        activeVidsLaneOwnerGroup.delete(owner);
        try {
          extRelease?.();
        } catch {}
      },
    };
  };
  const POV_MAX_VIDEO_ATTEMPTS = 3;
  const POV_RULES =
    'First-person point of view: the camera IS the eyes of the person, at their eye height, moving with their head and breathing (a slight natural handheld sway, never a fixed camera, never a drone). The eyes look where the action is (ahead, up, to the side, or at what the hands are doing), at the eye height of someone standing unless the scene says they sit, kneel or lie. Their own hands and forearms come into view from their eyes with the same skin and sleeves as in the reference picture; their legs, lap and feet are seen only when the scene says they look down at them. Their face is never seen: no mirrors, no reflections, no shadows showing the face. Hands keep exactly five fingers each and never melt, multiply or change. The place is alive: people of the time are around and react to the person without words (they turn and stare, step aside, bump a shoulder, hold out something, wave them on, run past), kept at a few steps or more, never filling the frame with faces; anyone seen keeps the same face, body and proportions the whole shot, never melting, stretching, merging with objects or changing limbs. Object permanence: every object keeps its shape, size and number. Other people never look into the lens for long and never speak clear words: only murmurs, shouts without words, breathing and the sound of the place. No on-screen text, captions or subtitles. CATASTROPHE WITH BALANCE (scenes whose narration tells a disaster: a storm, a shipwreck, a fire, a battle, a collapse, a flood, an epidemic\'s peak): SHOW the catastrophe with real force and scale, never a calm stand-in. In those scenes waves may crash over decks, ships heel hard, split and break up, masts and sails fall, buildings burn, smoke and debris fill the air, crowds run, and people brace, cling to ropes or fight the water, seen at a distance, from behind or as silhouettes against the fire or the storm; the view itself stays steady (only the slight natural sway of the person\'s head, no shaking) so the image does not deform. Show the human cost through what it leaves: wreckage and floating cargo, an empty boat, a hat on the sand, a line of exhausted survivors, faces of fear or exhaustion with no injuries. NEVER (UNBREAKABLE, YouTube/TikTok monetization and Google Flow filters): blood, wounds, injured or lifeless bodies in view, people on fire, mutilation, children suffering, or anyone hurt in close-up. In the first shots show the danger and the destruction, never an injured person.';
  const povReviewPrompt = (shot: PovShotOrder, person: string, frameTimes: number[], seconds: number) =>
    [
      `Revisa el video adjunto: una toma en primera persona (la cámara son los ojos de ${person}) de unos ${seconds} segundos para el tráiler de un documental histórico, contra el prompt con el que se creó.`,
      `Adjuntos, en este orden: el video, su imagen inicial, la imagen de referencia de las manos y la ropa de la persona${
        frameTimes.length ? ` y ${frameTimes.length} fotogramas sacados del video en los segundos ${frameTimes.map((t) => t.toFixed(1)).join(', ')}` : ''
      }.`,
      'Comprueba, toma por toma: 1) que se ve como si fueran los ojos de la persona (sus manos, brazos o cuerpo desde su mirada; nunca su cara, ni espejos); 2) que las manos y las mangas son las de la referencia (misma piel, misma ropa) y tienen cinco dedos, sin deformarse ni duplicarse; 3) que ningún objeto aparece, desaparece, cambia de forma o se duplica; 4) que nadie habla con palabras claras; 5) que la acción, el lugar y la época coinciden con el prompt; 6) que la mirada va hacia donde ocurre la acción (al frente, arriba, a un lado o a lo que hacen las manos), a la altura de los ojos de alguien de pie, y que NO se ven su regazo, sus piernas ni sus pies, salvo que el prompt diga que está tumbado, sentado o que mira hacia abajo (si se ven sin que el prompt lo diga, es ❌ con causa imagen); 7) que ninguna persona aparece de la nada ni desaparece: alguien que entra en cuadro tiene que llegar caminando desde un borde o desde detrás de algo que se ve; si una persona (o un objeto) aparece o desaparece de golpe en mitad de la toma, aunque sea al fondo, el veredicto es ❌ con causa video, nunca ⚠️; 8) que ninguna persona, tampoco las del fondo, se deforma: mira su cara, cuerpo, brazos y piernas en cada fotograma; si alguien se estira, se funde con otra cosa, pierde o gana miembros o cambia de cara, es ❌, nunca ⚠️ (causa imagen si ya está deformada en la imagen inicial, causa video si se deforma al moverse); 9) catástrofe con balance: una toma que muestra un desastre con fuerza (olas rompiendo, barcos partiéndose, mástiles cayendo, fuego, humo, gente huyendo o luchando contra el agua de lejos, de espaldas o en silueta) NO se rechaza por eso; sí es ❌ si se ve sangre, heridas, cuerpos heridos o sin vida, personas ardiendo, mutilación, niños sufriendo o alguien herido en primer plano (causa imagen si ya está en la imagen inicial, causa video si aparece al moverse).',
      `Prompt del video: «${cameraWithoutTripod(cleanFlowPrompt(shot.videoPrompt))}»`,
      'Escribe una línea que empiece por «Objetos:» con cada objeto importante y las manos, y si en algún momento cambian.',
      'Escribe una línea que empiece por «Personas:» con quién aparece aparte de la persona que mira y si alguien aparece, desaparece o cambia.',
      'Termina con estas tres líneas exactas, en este orden y al final de todo:',
      'RESUMEN: una frase con lo más importante.',
      'VEREDICTO: ✅ si está bien, ⚠️ si hay un detalle menor, ❌ si hay que regenerarlo.',
      'CAUSA: imagen si el fallo ya está en la imagen inicial, video si aparece al animar, ninguna si no hay fallo.',
    ].join('\n');
  const OWN_SCENE_LOOK_WIDE =
    'Landscape 16:9, photorealistic, cinematic; the main subject near the centre, so that it still reads when the picture is cut to a vertical one. No text, no logos, nothing later than the time of the story. Hands with exactly five fingers.';
  const OWN_SCENE_CHECKS_WIDE = [
    'Época y lugar: ropa, armas, barcos, edificios, objetos, plantas y personas son los de la historia; cualquier cosa posterior o de otro lugar es ❌.',
    'Lo principal queda cerca del centro: la escena se recortará en vertical.',
  ];
  const OWN_SCENE_LOOK_VERTICAL =
    'Vertical 9:16 portrait framing, photorealistic, cinematic; compose naturally for a full vertical 9:16 frame (no black bars or letterbox). No text, no logos, nothing later than the time of the story. Hands with exactly five fingers.';
  const OWN_SCENE_CHECKS_VERTICAL = [
    'Época y lugar: ropa, armas, barcos, edificios, objetos, plantas y personas son los de la historia; cualquier cosa posterior o de otro lugar es ❌.',
    'Encuadre vertical 9:16 real: la escena está compuesta en vertical (sin franjas negras ni recorte forzado).',
  ];
  const ownSceneReviewPrompt = (shot: PovShotOrder, about: string, seconds: number, picture: boolean, times: number[]) =>
    [
      `Revisa el video adjunto: una escena de unos ${seconds} segundos para un video corto sobre «${about}», contra el pedido con el que se creó.`,
      `Adjuntos, en este orden: el video${picture ? ', su imagen inicial' : ''}${times.length ? ` y fotogramas sacados del video en los segundos ${times.map((t) => t.toFixed(1)).join(', ')}` : ''}.`,
      `Pedido de la imagen: «${cleanFlowPrompt(shot.imagePrompt)}»`,
      `Pedido del movimiento: «${cameraWithoutTripod(cleanFlowPrompt(shot.videoPrompt))}»`,
      'Mira segundo a segundo: 1) que es la escena pedida; 2) que ropa, objetos, edificios y personas son de la época y el lugar de la historia; 3) que ningún objeto ni persona aparece, desaparece, se funde o cambia; 4) manos, caras y movimientos naturales; 5) que no hay textos, logotipos ni marcas de agua.',
      'Escribe una línea que empiece por «Objetos:» y otra que empiece por «Personas:» con lo que ves y si cambia.',
      'Termina con estas tres líneas exactas, en este orden y al final de todo:',
      'RESUMEN: una frase con lo más importante.',
      'VEREDICTO: ✅ si está bien, ⚠️ si hay un detalle menor, ❌ si hay que regenerarlo.',
      'CAUSA: imagen si el fallo ya está en la imagen inicial, video si aparece al animar, ninguna si no hay fallo.',
    ].join('\n');
  const writeMedia = async (outDir: string, baseName: string, dataUrl: string, kind: 'video' | 'image'): Promise<string> => {
    const parsed = parseBase64DataUrl(dataUrl);
    const bad = checkMedia(dataUrl, kind);
    if (bad || !parsed) throw new Error(bad || 'el archivo llegó vacío');
    const mime = parsed.mime;
    const buf = Buffer.from(parsed.base64, 'base64');
    fs.mkdirSync(outDir, { recursive: true });
    if (kind === 'video') {
      const f = path.join(outDir, `${baseName}.mp4`);
      fs.writeFileSync(`${f}.nuevo`, buf);
      fs.renameSync(`${f}.nuevo`, f);
      return f;
    }
    // pictures always as JPG (Vids takes JPG or PNG only; Gemini may answer WebP)
    const f = path.join(outDir, `${baseName}.jpg`);
    const tmp = path.join(outDir, `.${baseName}.${mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'}`);
    fs.writeFileSync(tmp, buf);
    if (/\.jpg$/.test(tmp)) fs.renameSync(tmp, f);
    else {
      const r = await run(deps.ffmpegPath(), ['-hide_banner', '-nostdin', '-y', '-i', tmp, '-q:v', '2', f]);
      fs.rmSync(tmp, { force: true });
      if (r.code !== 0 || !fs.existsSync(f)) throw new Error('no se pudo convertir la imagen a JPG');
    }
    return f;
  };
  const videoSeconds = async (file: string): Promise<number> => {
    const r = await run(deps.ffmpegPath(), ['-hide_banner', '-nostdin', '-i', file]);
    const dm = r.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    return dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : 0;
  };

  async function runPovShots(spec: PovRunSpec): Promise<PovRunResult> {
    if (!spec.own && spec.shots.some((s) => s.imageOnly)) {
      return { ok: false, error: 'imageOnly solo está permitido con escenas propias (own).' };
    }
    const povEngine = normalizePovEngineLane(spec);
    const engineLabel = povEngine === 'FLOW' ? 'Google Flow' : povEngine === 'VIDS' ? 'Google Vids' : 'Gemini';
    const existingOnEngine = povActiveByEngine.get(povEngine);
    if (existingOnEngine) {
      return {
        ok: false,
        error: `${engineLabel} ya está haciendo las escenas de otro tráiler o viral (${existingOnEngine.tid}): espera a que termine.`,
      };
    }
    const outDirId = canonicalDiskIdentity(spec.outDir);
    const stateFileId = canonicalDiskIdentity(spec.stateFile);
    for (const [otherEngine, entry] of povActiveByEngine.entries()) {
      if (entry.tid === spec.tid) {
        return {
          ok: false,
          error: `Esta pieza (${spec.tid}) ya está corriendo en ${otherEngine}: espera a que termine.`,
        };
      }
      if (sameDiskIdentity(entry.outDirId, outDirId) || sameDiskIdentity(entry.stateFileId, stateFileId)) {
        return {
          ok: false,
          error: `Otro trabajo activo en ${otherEngine} (${entry.tid}) usa la misma carpeta o archivo de estado: espera a que termine.`,
        };
      }
    }
    const povDocTitle = String(findDoc(spec.docId)?.title || '');
    if (activeDocId) {
      const parallelOk =
        canRunParallelDocAndShort(activeDocId, activeDocTitle) &&
        canRunParallelDocAndShort(spec.docId, povDocTitle);
      if (!parallelOk) {
        return { ok: false, error: 'La producción automática de un documental está usando Gemini (solo hace un video a la vez): espera a que termine o párala, y vuelve a pedir el Tráiler 3.' };
      }
      parallelSessionActive = true;
    }
    povActiveByEngine.set(povEngine, {
      tid: spec.tid,
      docId: spec.docId,
      docTitle: povDocTitle,
      outDirId,
      stateFileId,
    });
    const own = spec.own;
    const label = own?.label || 'Tráiler 3';
    const failed = new Map<number, string>();
    letFileReviewGo('Empezaron las escenas de un corto: la revisión del archivo se soltó. Vuelve a pedirla cuando termine.');
    let state: any = {};
    try {
      state = JSON.parse(fs.readFileSync(spec.stateFile, 'utf8')) || {};
    } catch {}
    state.shots = state.shots && typeof state.shots === 'object' ? state.shots : {};
    // Skeptic R2 #3: per-(piece, shotNumber) credit ledger lives OUTSIDE state.shots so editing prompts/ref/duration NEVER refunds spent budget!
    state.flowShotCredits = state.flowShotCredits && typeof state.flowShotCredits === 'object' ? state.flowShotCredits : {};
    const getShotSpentCredits = (shotNum: number): number => {
      const k = String(shotNum);
      return Math.max(
        0,
        Number(state.flowShotCredits?.[k] || 0),
        Number(state.shots?.[k]?.flowCreditsSpent || 0)
      );
    };
    const addShotSpentCredits = (shotNum: number, delta: number) => {
      const k = String(shotNum);
      const nextShot = Math.max(0, getShotSpentCredits(shotNum) + delta);
      state.flowShotCredits[k] = nextShot;
      if (state.shots?.[k]) state.shots[k].flowCreditsSpent = nextShot;
      state.flowCreditsSpent = Math.max(0, (Number(state.flowCreditsSpent) || 0) + delta);
    };
    const save = () => {
      try {
        fs.mkdirSync(path.dirname(spec.stateFile), { recursive: true });
        const tmp = `${spec.stateFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
        fs.renameSync(tmp, spec.stateFile);
      } catch {}
    };
    // An order that waits out «one video at a time» and Gemini's pauses, as the documentary's production does
    // A wait that «Parar» cuts short
    const wait = async (ms: number) => {
      const until = Date.now() + ms;
      while (Date.now() < until && !spec.cancelled()) await new Promise((r) => setTimeout(r, 1000));
    };
    const ask = async (kind: OrderKind, prompt: string, attach: string[], timeoutMs: number, extra: Record<string, any> = {}): Promise<OrderOutcome> => {
      let busy = 0;
      let limit = 0;
      let restarted = 0;
      for (;;) {
        if (spec.cancelled()) return { ok: false, error: 'Parado.' };
        const release =
          kind === 'REVIEW'
            ? await takeReviewTurn(spec.cancelled)
            : kind === 'IMAGE' || kind === 'VIDEO'
            ? await takeGeminiMediaTurn(`pov:${spec.tid}:${kind}`, spec.cancelled, () => isPovTidActive(spec.tid), { forceLocalSerialize: true })
            : null;
        if ((kind === 'REVIEW' || kind === 'IMAGE' || kind === 'VIDEO') && !release) return { ok: false, error: 'Parado.' };
        let out: OrderOutcome;
        try {
          if (spec.cancelled()) return { ok: false, error: 'Parado.' };
          out = await sendOrder(kind, spec.docId, prompt, attach, timeoutMs, { ownerTag: `pov:${spec.tid}`, ...extra }, spec.cancelled);
        } finally {
          if (release) release();
        }
        if (kind === 'REVIEW') {
          if (out.ok) reviewSemaphore.noteSuccess();
          else if (isLimit(out)) reviewSemaphore.noteRateLimit();
        }
        if (out.ok || spec.cancelled()) return out;
        if (out.restarted && restarted < 5) {
          restarted++;
          await wait(15000);
          continue;
        }
        if (ONE_AT_A_TIME_RE.test(String(out.error || '')) && busy < 5) {
          busy++;
          spec.progress('Gemini sigue con otro video: se espera 3 minutos y se vuelve a pedir…', -1);
          await wait(3 * 60 * 1000);
          continue;
        }
        if (kind !== 'VIDS' && isLimit(out) && limit < 4) {
          limit++;
          spec.progress(`Gemini pide esperar (${String(out.error || '').slice(0, 80)}); se vuelve a pedir en 30 minutos (${limit}/4)…`, -1);
          await wait(30 * 60 * 1000);
          continue;
        }
        return out;
      }
    };
    // The check of a shot's opening frame before its video (12/18/2026, the user: «que valga para todos los clips que
    // hacemos, documentales y trailers 3»): as the documentary's clips, two pictures at most; the second one still ❌
    // goes on to its video and is noted in `warnings`. Never twice for the same picture.
    const warningOf = new Map<number, string>();
    const povRejectDir = path.join(dir, 'rechazados', spec.tid.replace(/[^a-zA-Z0-9_-]/g, '_'));
    const checkShotImage = async (
      shot: PovShotOrder,
      s2: any,
      label: string,
      imageFile: string,
      refFile: string,
      pct: number,
      isVertical = false
    ): Promise<'ok' | 'stop' | 'remake'> => {
      if (!own && imageChecksOff()) return 'ok';
      const hash = fileHash(imageFile);
      const known = s2.imageCheck && s2.imageCheck.hash && s2.imageCheck.hash === hash ? s2.imageCheck : undefined;
      if (known) {
        if (known.gaveUp && !warningOf.has(shot.n)) {
          warningOf.set(shot.n, `${label}: su primer fotograma sigue mal tras ${MAX_IMAGE_CHECKS} imágenes («${String(known.summary).slice(0, 160)}»).`);
        }
        if (known.verdict !== 'bad' || known.gaveUp) return 'ok';
        s2.imageChecks = Math.max(Number(s2.imageChecks) || 0, 1);
      } else {
        s2.imageChecks = (Number(s2.imageChecks) || 0) + 1;
        spec.progress(`${label}: Gemini revisa su primer fotograma antes del video (imagen ${s2.imageChecks} de ${MAX_IMAGE_CHECKS})…`, pct);
        const t0 = Date.now();
        const rev = await ask(
          'REVIEW',
          imageReviewPrompt({
            what: own ? `el primer fotograma de una escena para un video corto sobre: ${own.about}` : `el primer fotograma de una toma en primera persona (la cámara son los ojos de ${spec.person}) para el tráiler de un documental histórico`,
            imagePrompt: own && !isVertical ? wideSceneOrder(shot.imagePrompt) : shot.imagePrompt,
            videoPrompt: own && !isVertical ? wideSceneOrder(shot.videoPrompt) : shot.videoPrompt,
            refNames: own ? [] : ['las manos, los brazos, las mangas y la ropa de la persona que mira'],
            extraChecks: own ? (isVertical ? OWN_SCENE_CHECKS_VERTICAL : OWN_SCENE_CHECKS_WIDE) : [
              'Se ve desde los ojos de la persona, a la altura de sus ojos: sus manos, brazos o cuerpo desde su mirada; nunca su cara, ni espejos o reflejos que la muestren.',
              'Las manos y las mangas que se ven son las de la referencia (misma piel, misma ropa, mismos objetos).',
              // Viral Clips, 12/18/2026: every opening frame looked down at the sailor's lap (the reference's pose)
              'La mirada va a la acción de la escena: si se ven el regazo, las piernas o los pies sin que el prompt diga que la persona está tumbada, sentada o mirando hacia abajo, es ❌.',
            ],
          }),
          own ? [imageFile] : [imageFile, refFile],
          IMAGE_REVIEW_TIMEOUT_MS
        );
        if (spec.cancelled()) {
          s2.imageChecks = Math.max(0, (Number(s2.imageChecks) || 1) - 1);
          return 'stop';
        }
        const ms = Date.now() - t0;
        if (!rev.ok || !rev.text) {
          if (own) {
            s2.imageCheck = { verdict: 'warn', summary: `no se pudo revisar la imagen (${String(rev.error || 'sin respuesta').slice(0, 160)})`, file: path.basename(imageFile), hash, at: Date.now(), ms };
            save();
            warningOf.set(shot.n, `${label}: no se pudo revisar su primer fotograma (${String(rev.error || 'sin respuesta').slice(0, 120)}); la imagen anterior se conserva.`);
            return 'stop';
          }
          // a check that could not be made never holds the shot back (the video review still sees the picture)
          s2.imageCheck = { verdict: 'warn', summary: `no se pudo revisar la imagen (${String(rev.error || 'sin respuesta').slice(0, 160)})`, file: path.basename(imageFile), hash, at: Date.now(), ms };
          save();
          return 'ok';
        }
        s2.imageCheck = { ...parseImageReview(rev.text), file: path.basename(imageFile), hash, at: Date.now(), ms };
        const icon = s2.imageCheck.verdict === 'ok' ? '✅' : s2.imageCheck.verdict === 'warn' ? '⚠️' : '❌';
        console.log(`[Tráiler 3] ${spec.tid} escena ${shot.n} · imagen inicial ${icon} (${Math.round(ms / 1000)} s): ${String(s2.imageCheck.summary).slice(0, 200)}`);
        save();
        if (s2.imageCheck.verdict !== 'bad') return 'ok';
      }
      if ((Number(s2.imageChecks) || 0) >= MAX_IMAGE_CHECKS) {
        s2.imageCheck.gaveUp = true;
        save();
        warningOf.set(shot.n, `${label}: su primer fotograma sigue mal tras ${MAX_IMAGE_CHECKS} imágenes («${String(s2.imageCheck.summary).slice(0, 160)}»).`);
        spec.progress(`${label}: su primer fotograma sigue mal tras ${MAX_IMAGE_CHECKS} imágenes; se hace el video igual y queda anotado…`, pct);
        return 'ok';
      }
      keepCopyOut(imageFile, povRejectDir);
      fs.rmSync(imageFile, { force: true });
      save();
      spec.progress(`${label}: su primer fotograma no sirve; se rehace antes del video…`, pct);
      return 'remake';
    };
    try {
      const outDir = spec.outDir;
      fs.mkdirSync(outDir, { recursive: true });
      const total = spec.shots.length;
      // 1. The reference picture of the person's hands and clothes. Standing, hands raised in front: a reference
      // looking down at the lap made every shot copy that pose (12/18/2026), so it shows only the hands and sleeves.
      // (the "v2|" in its key makes a reference from before that change be drawn again, and its shots with it)
      const refFile = path.join(outDir, 'POV_Referencia.jpg');
      const refKey = povRefKey(spec.refPrompt);
      if (!own && (!fs.existsSync(refFile) || state.refPrompt !== refKey)) {
        spec.progress('Tráiler 3: Gemini dibuja las manos y la ropa de la persona (referencia)…', 1);
        const out = await ask(
          'IMAGE',
          `Reference picture of how this person's hands, skin and sleeves look, seen from their own eyes while STANDING: both hands raised in front of them at chest height, one showing the palm and one the back, forearms and sleeves in view, the front of the shirt at the bottom edge, the place softly behind them; their legs, lap and feet are out of the frame, whatever the description below says about posture. Their face is never seen. The person and the place: ${cleanFlowPrompt(spec.refPrompt)} Hands with exactly five fingers. Landscape 16:9, photorealistic, cinematic natural light, no text.`,
          [],
          IMAGE_TIMEOUT_MS
        );
        if (!out.ok || !out.dataUrl) return { ok: false, error: `No se pudo crear la imagen de referencia de la persona: ${String(out.error || 'Gemini no la devolvió').slice(0, 200)}` };
        await writeMedia(outDir, 'POV_Referencia', out.dataUrl, 'image');
        state.refPrompt = refKey;
        // a new person: every shot is made again
        state.shots = {};
        save();
      }
      const files: Record<number, string> = {};
      const noteOwnVerdict = (shot: PovShotOrder, file: string, markBefore: string, r: { verdict: Verdict; summary: string }): boolean => {
        // (another file was put in its place while it was looked at: that one has no verdict)
        if (!markBefore || sceneFileMark(file) !== markBefore) return false;
        state.verdicts = {
          ...(state.verdicts || {}),
          [String(shot.n)]: { mark: markBefore, promptMark: shotPromptMark(shot), verdict: r.verdict, summary: String(r.summary || '').slice(0, 400), at: Date.now() },
        };
        save();
        return true;
      };
      /** One scene's video looked at by Gemini against its order. A string: why it could not be. */
      const reviewOwnScene = async (shot: PovShotOrder, file: string, picture: string): Promise<ReturnType<typeof parseReview> | string> => {
        const secs = (await videoSeconds(file)) || shot.seconds;
        const framesDir = path.join(dir, 'fotogramas', spec.tid.replace(/[^a-zA-Z0-9_-]/g, '_'), `escena_${shot.n}`);
        const frames = await reviewFrames(deps.ffmpegPath(), file, framesDir, runBackgroundProcess, { durationSec: secs });
        try {
          const prompt = ownSceneReviewPrompt(shot, own?.about || '', Math.round(secs), Boolean(picture), frames.flatMap((f) => f.times || [f.t]));
          const rev = await ask('REVIEW', prompt, [file, ...(picture ? [picture] : []), ...frames.map((f) => f.file)], REVIEW_TIMEOUT_MS);
          if (!rev.ok || !rev.text) return isLimit(rev) ? `Gemini llegó a su límite de uso («${String(rev.error || '').slice(0, 120)}»).` : String(rev.error || 'Gemini no contestó.');
          return hasVerdict(rev.text) ? parseReview(rev.text) : 'Gemini contestó sin veredicto.';
        } finally {
          fs.rmSync(framesDir, { recursive: true, force: true });
        }
      };
      let vidsDocUrl = String(state.vidsDocUrl || '');
      let flowDriver: FlowCdpDriver | null = null;
      let flowLaneClaim: { ok: boolean; busyReason?: string; release?: () => void } | null = null;
      let flowProjectUrl = String(state.flowProjectUrl || '');
      const shortTag = spec.tid.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-18);
      const ensureOwnFlow = async (): Promise<{ ok: true; driver: FlowCdpDriver } | { ok: false; error: string }> => {
        if (flowDriver) return { ok: true, driver: flowDriver };
        if (deps.acquireFlowLane) {
          // Keep the lane held until finally() closes Flow and clears this engine's POV slot (never release mid-stop).
          const claim = deps.acquireFlowLane(`flow-own:${spec.tid}`, { isAlive: () => isPovTidActive(spec.tid) });
          if (!claim.ok) {
            return { ok: false, error: `Google Flow está ocupado (${claim.busyReason || 'otro trabajo en curso'}). Vuelve a intentarlo en unos minutos.` };
          }
          flowLaneClaim = claim;
        }
        try {
          const openDriver = deps.openOwnFlowDriver || FlowCdpDriver.open;
          const drv = await openDriver(deps.dataDir, { keepBehind: Boolean(deps.closeIdleFlowChrome) && flowAutoCloseOn() });
          drv.refuseCredits = true;
          drv.approveOnce = true;
          drv.activeOrderBudget = { expectedFree: true, expectedCount: 1, maxCreditsPerItem: 0 };
          await drv.attachToFlowTab(flowProjectUrl);
          const proj = await drv.ensureProject(`Huellas Cortos · ${String(own?.about || label).slice(0, 60)}`, '9:16', flowProjectUrl);
          if (proj.blocked?.blocked) {
            drv.close();
            flowLaneClaim?.release?.();
            flowLaneClaim = null;
            return { ok: false, error: proj.blocked.reason };
          }
          flowDriver = drv;
          if (proj.projectUrl) {
            flowProjectUrl = proj.projectUrl;
            state.flowProjectUrl = flowProjectUrl;
            save();
          }
          return { ok: true, driver: drv };
        } catch (err: any) {
          flowLaneClaim?.release?.();
          flowLaneClaim = null;
          throw err;
        }
      };
      try {
      let fatalAbortError: string | null = null;
      const isRunAborted = () => Boolean(spec.cancelled() || fatalAbortError);
      const processShot = async (i: number): Promise<PovRunResult | null> => {
        if (isRunAborted()) return { ok: false, error: fatalAbortError || 'Parado.' };
        const shot = spec.shots[i];
        const resolveShotEngine = (attemptsDone: number): 'FLOW' | 'GEMINI' | 'VIDS' => {
          if (!own) return spec.engine === 'VIDS' ? 'VIDS' : 'GEMINI';
          if (shot.hasPeople) {
            // Raydel & Despachador (12/31 6:06–6:07 PM): when VIDS monthly quota is exhausted, NEVER bounce people
            // scenes back to VIDS; run on FLOW (Lower Priority 0 cr first, <= 24 cr cap) or GEMINI (0 cr)!
            if (spec.vidsQuotaExhausted === true && (spec.engine === 'FLOW' || spec.engine === 'GEMINI')) {
              return spec.engine;
            }
            // Raydel's people rule: attempts 1 and 2 ALWAYS go to Vids (0 cr); attempt 3 only tries Flow Lower Priority (0 cr).
            if (attemptsDone < 2) return 'VIDS';
            return spec.engine === 'FLOW' ? 'FLOW' : 'VIDS';
          }
          return spec.engine;
        };
        const engine = resolveShotEngine(0);
        const isVerticalFor = (_eng: 'FLOW' | 'GEMINI' | 'VIDS') => Boolean(own);
        const key = povKey(shot, engine);
        const base = own ? `Escena_${pad(shot.n)}` : `POV_${pad(shot.n)}`;
        const st: any = state.shots[String(shot.n)] || {};
        const videoFile = path.join(outDir, `${base}.mp4`);
        const imageFile = path.join(outDir, `${base}_Imagen.jpg`);
        // (of a short's new scenes only the ones to be made come here, also one that is there and has a fault)
        if (!own && isPovShotKept(st, shot, engine, videoFile)) {
          files[shot.n] = videoFile;
          // a shot kept from an earlier run keeps its notice (12/18/2026)
          if (st.imageCheck?.gaveUp) warningOf.set(shot.n, `Escena ${i + 1}: su primer fotograma quedó marcado («${String(st.imageCheck.summary || '').slice(0, 160)}»); se usa así.`);
          return null;
        }
        // A shot not finished gets its full tries again on every run (the last run may have stopped on it)
        if (st.key === key) {
          st.done = false;
          st.attempts = 0;
          st.imageAttempts = 0;
          st.imageChecks = 0;
        }
        let promptChangedNeedFreshImage = false;
        if (st.key !== key) {
          // another prompt or length: a fresh shot (for own scenes, keep existing Escena_NN_Imagen.jpg on disk until replacement passes review)
          if (st.imagePrompt !== cleanFlowPrompt(shot.imagePrompt)) {
            if (own) promptChangedNeedFreshImage = true;
            else fs.rmSync(imageFile, { force: true });
          }
          const keepPending =
            own && shot.reviewOnly && st.pendingFile
              ? {
                  pendingFile: st.pendingFile,
                  pendingMark: st.pendingMark,
                  pendingPromptMark: st.pendingPromptMark,
                  baseMarkAtPending: st.baseMarkAtPending,
                }
              : {};
          state.shots[String(shot.n)] = { key, imagePrompt: cleanFlowPrompt(shot.imagePrompt), attempts: 0, imageAttempts: 0, reviews: [], ...keepPending };
        }
        const s2: any = state.shots[String(shot.n)];
        save();
        if (own && shot.reviewOnly) {
          spec.progress(`${label} · escena ${i + 1} de ${total}: Gemini la revisa…`, 2 + Math.round((i / total) * 96));
          // Pending scene (saved when Gemini couldn't answer before) is reviewed BEFORE the old file is ever touched.
          const pendingName = String(s2.pendingFile || '');
          const pendingPath = pendingName ? path.join(outDir, path.basename(pendingName)) : '';
          if (pendingName) {
            const curVideoState = readSceneFileState(videoFile);
            const pendingState = readSceneFileState(pendingPath);
            if (curVideoState.status === 'error') {
              failed.set(shot.n, `Escena ${shot.n}: no se pudo leer el archivo actual (${curVideoState.error}); se detiene sin sobrescribir ni borrar nada.`);
              return null;
            }
            if (pendingState.status === 'error') {
              failed.set(shot.n, `Escena ${shot.n}: no se pudo leer la escena pendiente (${pendingState.error}); se detiene sin sobrescribir ni borrar nada.`);
              return null;
            }
            const curVideoMark = curVideoState.status === 'ok' ? curVideoState.mark : '';
            const pendingMark = pendingState.status === 'ok' ? pendingState.mark : '';
            const incompatiblePending =
              pendingState.status === 'missing' ||
              (s2.pendingMark && pendingMark !== s2.pendingMark) ||
              (s2.baseMarkAtPending === '' && curVideoState.status !== 'missing') ||
              (s2.baseMarkAtPending !== undefined && s2.baseMarkAtPending !== '' && curVideoMark !== s2.baseMarkAtPending);
            if (incompatiblePending) {
              // Move the incompatible pending file aside, clear pending metadata, and fall through to review the current file.
              if (pendingPath && pendingState.status === 'ok') {
                keepCopyOut(pendingPath, povRejectDir);
                fs.rmSync(pendingPath, { force: true });
              }
              delete s2.pendingFile;
              delete s2.pendingMark;
              delete s2.pendingPromptMark;
              delete s2.baseMarkAtPending;
              save();
            } else {
              const seenPending = await reviewOwnScene(shot, pendingPath, '');
              if (spec.cancelled()) return { ok: false, error: 'Parado.' };
              if (typeof seenPending === 'string') {
                if (/límite/i.test(seenPending)) return { ok: false, error: seenPending };
                failed.set(shot.n, `Escena ${shot.n} (pendiente): ${seenPending}`);
                return null;
              }
              const pendingAfter = readSceneFileState(pendingPath);
              if (pendingAfter.status !== 'ok' || pendingAfter.mark !== pendingMark) {
                if (pendingAfter.status === 'ok') keepCopyOut(pendingPath, povRejectDir);
                delete s2.pendingFile;
                delete s2.pendingMark;
                delete s2.pendingPromptMark;
                delete s2.baseMarkAtPending;
                save();
                failed.set(shot.n, `Escena ${shot.n}: la escena pendiente cambió o no se pudo leer durante la revisión; se conserva aparte y no se aprueba.`);
                return null;
              }
              if (seenPending.verdict === 'bad') {
                keepCopyOut(pendingPath, povRejectDir);
                fs.rmSync(pendingPath, { force: true });
                delete s2.pendingFile;
                delete s2.pendingMark;
                delete s2.pendingPromptMark;
                delete s2.baseMarkAtPending;
                s2.reviews = [...(s2.reviews || []), { ...seenPending, at: Date.now() }].slice(-6);
                save();
                failed.set(shot.n, `Escena ${shot.n}: la pendiente fue rechazada («${String(seenPending.summary || '').slice(0, 140)}»); se conserva la anterior.`);
                return null;
              }
              const latestVideoState = readSceneFileState(videoFile);
              if (latestVideoState.status === 'error') {
                failed.set(shot.n, `Escena ${shot.n}: no se pudo leer el archivo actual antes de instalar la pendiente (${latestVideoState.error}); se detiene sin sobrescribir.`);
                return null;
              }
              const latestVideoMark = latestVideoState.status === 'ok' ? latestVideoState.mark : '';
              if (
                (s2.baseMarkAtPending === '' && latestVideoState.status !== 'missing') ||
                (s2.baseMarkAtPending !== undefined && s2.baseMarkAtPending !== '' && latestVideoMark !== s2.baseMarkAtPending)
              ) {
                // Someone replaced the file while Gemini was reviewing pending: preserve theirs, set pending aside, clear pending.
                keepCopyOut(pendingPath, povRejectDir);
                fs.rmSync(pendingPath, { force: true });
                delete s2.pendingFile;
                delete s2.pendingMark;
                delete s2.pendingPromptMark;
                delete s2.baseMarkAtPending;
                save();
                failed.set(shot.n, `Escena ${shot.n}: alguien cambió el archivo mientras esperaba revisión; se conserva el suyo y se aparta la pendiente.`);
                return null;
              }
              if (latestVideoState.status === 'ok') keepCopyOut(videoFile, povRejectDir);
              fs.renameSync(pendingPath, videoFile);
              delete s2.pendingFile;
              delete s2.pendingMark;
              delete s2.pendingPromptMark;
              delete s2.baseMarkAtPending;
              s2.done = true;
              s2.seconds = await videoSeconds(videoFile);
              if (noteOwnVerdict(shot, videoFile, pendingMark, seenPending)) files[shot.n] = videoFile;
              else failed.set(shot.n, `Escena ${shot.n}: el archivo cambió al guardarse; sin veredicto.`);
              return null;
            }
          }
          const markBefore = sceneFileMark(videoFile);
          const review = markBefore ? await reviewOwnScene(shot, videoFile, '') : null;
          if (spec.cancelled()) return { ok: false, error: 'Parado.' };
          if (typeof review === 'string') {
            if (/límite/i.test(review)) return { ok: false, error: review };
            failed.set(shot.n, `Escena ${shot.n}: ${review}`);
          } else if (review && !noteOwnVerdict(shot, videoFile, markBefore, review)) {
            failed.set(shot.n, `Escena ${shot.n}: el archivo cambió durante la revisión; sin veredicto.`);
          }
          return null;
        }
        const filesBefore = own ? sceneFileMark(videoFile) : '';
        const stagingImageFile = path.join(outDir, `${base}_Imagen.nueva.jpg`);
        let stagingExpectedMark = '';
        const safeCleanupStaging = () => {
          const st = readSceneFileState(stagingImageFile);
          if (st.status === 'missing') return;
          if (st.status === 'error') {
            // Never delete an unreadable staging file.
            return;
          }
          if (stagingExpectedMark && st.mark === stagingExpectedMark) {
            fs.rmSync(stagingImageFile, { force: true });
            return;
          }
          // File changed externally (or unexpected staging): keep aside instead of deleting unknown bytes!
          keepCopyOut(stagingImageFile, povRejectDir);
          try {
            fs.renameSync(stagingImageFile, path.join(outDir, `${base}_Imagen.cambiado_${Date.now()}.jpg`));
          } catch {}
        };
        let needFreshImage = Boolean(own && !shot.approvedImageMark && (filesBefore || promptChangedNeedFreshImage));
        if (shot.approvedImageMark && !shot.imageOnly && !shot.reviewOnly) {
          const curImgMark = sceneFileMark(imageFile);
          if (!curImgMark || curImgMark !== shot.approvedImageMark) {
            return {
              ok: false,
              error: `Escena ${shot.n}: la imagen inicial no coincide con la aprobada en la revisión conjunta. Repite «Revisar las 7 imágenes juntas» antes de animar.`,
            };
          }
        }
        const pctBase = 2 + Math.round((i / total) * 96);
        let prevShotEngine = engine;
        for (;;) {
          if (spec.cancelled()) {
            safeCleanupStaging();
            return { ok: false, error: 'Parado.' };
          }
          if (s2.attempts >= POV_MAX_VIDEO_ATTEMPTS) {
            safeCleanupStaging();
            const last = (s2.reviews || [])[s2.reviews.length - 1];
            if (own) {
              failed.set(shot.n, `Escena ${shot.n}: sigue mal tras ${s2.attempts} intentos${last?.summary ? ` («${String(last.summary).slice(0, 160)}»)` : ''}.`);
              break;
            }
            return {
              ok: false,
              error: `La escena ${i + 1} del Tráiler 3 sigue mal tras ${s2.attempts} intentos${last?.summary ? ` («${String(last.summary).slice(0, 160)}»)` : ''}. Se paró el tráiler: revísala en 07_Viral_Clips/Trailer3_POV y vuelve a pulsar «Vista previa» para intentarlo de nuevo.`,
            };
          }
          const shotEngine = resolveShotEngine(s2.attempts);
          const isVertical = isVerticalFor(shotEngine);
          // Switching from Vids (attempts 1–2) to Flow (attempt 3) needs a Flow-native opening frame (flowImgName)
          // WITHOUT deleting the previous Escena_NN_Imagen.jpg until the new one passes review.
          if (own && shotEngine !== prevShotEngine && (isVertical !== isVerticalFor(prevShotEngine) || (shotEngine === 'FLOW' && !s2.flowImgName))) {
            if (shot.approvedImageMark && !shot.imageOnly) {
              return {
                ok: false,
                error: `Escena ${shot.n}: cambiar de motor requiere una nueva imagen inicial; repite la revisión conjunta antes de animar en ${shotEngine}.`,
              };
            }
            needFreshImage = true;
            s2.imageChecks = 0;
          }
          prevShotEngine = shotEngine;
          const imgPromptText = own ? (isVertical ? cleanFlowPrompt(shot.imagePrompt) : wideSceneOrder(cleanFlowPrompt(shot.imagePrompt))) : cleanFlowPrompt(shot.imagePrompt);
          const vidPromptText = own ? (isVertical ? cleanFlowPrompt(shot.videoPrompt) : wideSceneOrder(cleanFlowPrompt(shot.videoPrompt))) : cleanFlowPrompt(shot.videoPrompt);
          const ownLook = isVertical ? OWN_SCENE_LOOK_VERTICAL : OWN_SCENE_LOOK_WIDE;
          let flowImgName = String(s2.flowImgName || '');
          let activeImageFile = imageFile;
          if (needFreshImage || !fs.existsSync(imageFile)) {
            // Write to staging while an older image exists so cancelling/failing never loses the previous image.
            const writeToStaging = Boolean(own && fs.existsSync(imageFile));
            const targetImageFile = writeToStaging ? stagingImageFile : imageFile;
            const targetImageBase = writeToStaging ? `${base}_Imagen.nueva` : `${base}_Imagen`;
            s2.imageAttempts = (s2.imageAttempts || 0) + 1;
            if (own && shotEngine === 'FLOW') {
              spec.progress(`${label} · escena ${i + 1} de ${total}: Flow (Nano Banana 3 · 0 cr) dibuja el primer fotograma 9:16…`, pctBase);
              const fReady = await ensureOwnFlow();
              if (!('driver' in fReady)) return { ok: false, error: fReady.error };
              const drv = fReady.driver;
              const useDirectGalleryImg =
                typeof drv.snapshotDirectGalleryKeys === 'function' &&
                typeof drv.waitAndFetchNewDirectImage === 'function';
              // Skeptic #1: NEVER send a new direct-mode order into a project that has an unresolved timed-out order!
              if (useDirectGalleryImg && state.flowPendingDirectOrder) {
                return {
                  ok: false,
                  error: `Hay un pedido directo previo sin resolver en este proyecto de Flow (${state.flowPendingDirectOrder.id}): se detiene para no recoger una tarjeta tardía equivocada. Para destrabarlo, revisa la galería de Flow y limpia flowPendingDirectOrder en state.json.`,
                  flowCreditsSpent: Number(state.flowCreditsSpent || 0),
                };
              }
              const dmImg = await drv.ensureDirectPromptMode?.({ projectUrl: flowProjectUrl, mode: 'image', aspectRatio: '9:16' });
              if (dmImg && !dmImg.ok) {
                return {
                  ok: false,
                  error: dmImg.reason || 'No se pudo confirmar modo directo Imagen en Flow: se detiene sin enviar.',
                  flowCreditsSpent: Number(state.flowCreditsSpent || 0),
                };
              }
              const zeroImg = await drv.verifyZeroCreditsDisplayed({ requireLowerPriority: false, requireImageMode: true, allowDisabledWhenEmpty: true });
              if ('reason' in zeroImg) return { ok: false, error: zeroImg.reason };
              // Skeptic #2: abort before sending if initial gallery snapshot fails!
              let beforeImgKeys: string[] = [];
              if (useDirectGalleryImg) {
                const snap = await drv.snapshotDirectGalleryKeys(flowProjectUrl);
                if ('error' in snap) {
                  return { ok: false, error: snap.error, flowCreditsSpent: Number(state.flowCreditsSpent || 0) };
                }
                beforeImgKeys = snap.keys;
                state.flowPendingDirectOrder = { id: `img_${shot.n}_t${s2.imageAttempts}`, kind: 'image', at: Date.now() };
                save();
              }
              flowImgName = `Short_${shortTag}_Img_${shot.n}_t${s2.imageAttempts}`;
              const imgOrder = useDirectGalleryImg
                ? `${imgPromptText} Story: ${own.about}. ${ownLook}`
                : `Generate 1 vertical 9:16 image using Nano Banana 3 (0 credits, Deep Thinking ON). Exact media name: ${flowImgName}\n${imgPromptText} Story: ${own.about}. ${ownLook}`;
              const sendImg = await drv.sendPromptAndWait(imgOrder, {
                timeoutMs: 6 * 60 * 1000,
                shouldStop: spec.cancelled,
                maxTotalCredits: 0,
                maxCreditsPerItem: 0,
                preferDirectMode: true,
                beforeClickCheck: (pt) => drv.verifyZeroCreditsDisplayed({ requireLowerPriority: false, requireImageMode: true, ...(pt ? { point: pt } : {}) }),
              });
              if (useDirectGalleryImg && sendImg.sent === false) {
                state.flowPendingDirectOrder = null;
                save();
              }
              if (sendImg.blocked) return { ok: false, error: sendImg.blockedReason || 'Google Flow pidió verificación en Chrome.' };
              if (drv.creditsRefused || drv.creditsExceededReason) {
                return { ok: false, error: drv.creditsExceededReason || 'Flow intentó cobrar créditos en un paso de 0 créditos: se detuvo sin generar.' };
              }
              if (!sendImg.ok) {
                if (useDirectGalleryImg && state.flowPendingDirectOrder) {
                  return { ok: false, error: `Flow no confirmó la imagen directa (${String(sendImg.error || 'sin respuesta').slice(0, 160)}): se detiene para no mezclar una tarjeta tardía.` };
                }
                if (s2.imageAttempts >= 3) {
                  failed.set(shot.n, `Escena ${shot.n}: Flow no pudo crear su imagen (${String(sendImg.error || 'sin respuesta').slice(0, 160)}).`);
                  break;
                }
                continue;
              }
              let imgUrl = '';
              if (useDirectGalleryImg) {
                const fetched = await drv.waitAndFetchNewDirectImage(beforeImgKeys, {
                  projectUrl: flowProjectUrl,
                  timeoutMs: 6 * 60 * 1000,
                  shouldStop: spec.cancelled,
                });
                if ('error' in fetched) {
                  // Skeptic #1: keep flowPendingDirectOrder set and STOP immediately (never send a 2nd order that could pick up a late card!)
                  return { ok: false, error: fetched.error, flowCreditsSpent: Number(state.flowCreditsSpent || 0) };
                }
                state.flowPendingDirectOrder = null;
                save();
                imgUrl = fetched.dataUrl;
                flowImgName = fetched.label || flowImgName;
              } else {
                await drv.waitForMediaItemsReady([flowImgName], { projectUrl: flowProjectUrl, timeoutMs: 6 * 60 * 1000, shouldStop: spec.cancelled });
                imgUrl = await drv.fetchMediaImageDataUrl(flowImgName, flowProjectUrl);
              }
              if (!imgUrl) {
                if (s2.imageAttempts >= 3) {
                  failed.set(shot.n, `Escena ${shot.n}: Flow no devolvió la imagen ${flowImgName}.`);
                  break;
                }
                continue;
              }
              await writeMedia(outDir, targetImageBase, imgUrl, 'image');
              s2.flowImgName = flowImgName;
              activeImageFile = targetImageFile;
              if (targetImageFile === stagingImageFile) stagingExpectedMark = sceneFileMark(stagingImageFile);
              save();
            } else {
              spec.progress(`${label} · escena ${i + 1} de ${total}: Gemini dibuja su primer fotograma…`, pctBase);
              const out = await ask(
                'IMAGE',
                own
                  ? `${imgPromptText} Story: ${own.about}. ${ownLook}`
                  : `Attached image 1 shows ONLY how the hands, skin and sleeves of the person whose eyes this is look: keep that look identical (and their clothes when seen), but do NOT copy its pose, framing or gaze. ${imgPromptText} First-person point of view from their eyes, at the eye height of someone standing unless this scene says they sit, kneel or lie, looking where this scene's action is (ahead, up, to the side, or at what the hands are doing). Only the hands and forearms that act come into the frame, usually from its bottom edge; their legs, lap and feet are NOT seen unless this scene says they look down at them. Their face is never seen. Hands with exactly five fingers. Landscape 16:9, photorealistic, cinematic, no text.`,
                own ? [] : [refFile],
                IMAGE_TIMEOUT_MS,
                own ? { aspectRatio: isVertical ? '9:16' : '16:9' } : {}
              );
              if (!out.ok || !out.dataUrl) {
                if (!isLimit(out) && isContentRefusalOutcome(out)) {
                  const errMsg = `Gemini rechazó la imagen por contenido («${String(out.error || '').slice(0, 140)}»); no se reintenta el mismo prompt.`;
                  if (own) {
                    failed.set(shot.n, `Escena ${shot.n}: ${errMsg}`);
                    break;
                  }
                  return { ok: false, error: `Escena ${i + 1} del Tráiler 3: ${errMsg}` };
                }
                if (own && !isLimit(out) && s2.imageAttempts >= 3) {
                  failed.set(shot.n, `Escena ${shot.n}: no se pudo crear su imagen (${String(out.error || 'Gemini no la devolvió').slice(0, 160)}).`);
                  break;
                }
                if (isLimit(out) || s2.imageAttempts >= 3) return { ok: false, error: `Escena ${i + 1} del Tráiler 3: no se pudo crear su primer fotograma (${String(out.error || 'Gemini no lo devolvió').slice(0, 160)}).` };
                continue;
              }
              await writeMedia(outDir, targetImageBase, out.dataUrl, 'image');
              activeImageFile = targetImageFile;
              if (targetImageFile === stagingImageFile) stagingExpectedMark = sceneFileMark(stagingImageFile);
              save();
            }
          }
          // Stop immediately if cancelled while the image was being generated (never review or promote staging).
          if (spec.cancelled()) {
            safeCleanupStaging();
            return { ok: false, error: 'Parado.' };
          }
          // Freeze the image content hash BEFORE Gemini checks it so a concurrent swap never gets installed unreviewed.
          const activeImgMarkBefore = sceneFileMark(activeImageFile);
          // its opening frame checked before its video (12/18/2026); promote staging ONLY after approval
          const chk = await checkShotImage(shot, s2, `${label} · escena ${i + 1} de ${total}`, activeImageFile, refFile, pctBase, isVertical);
          if (chk === 'stop' || spec.cancelled()) {
            if (activeImageFile === stagingImageFile) safeCleanupStaging();
            if (spec.cancelled()) return { ok: false, error: 'Parado.' };
            if (own) {
              failed.set(shot.n, `Escena ${shot.n}: no se pudo revisar la imagen nueva; la anterior se conserva.`);
              break;
            }
            return { ok: false, error: 'Parado.' };
          }
          if (chk === 'remake') {
            needFreshImage = true;
            continue;
          }
          if (!activeImgMarkBefore || sceneFileMark(activeImageFile) !== activeImgMarkBefore) {
            if (activeImageFile === stagingImageFile) safeCleanupStaging();
            failed.set(shot.n, `Escena ${shot.n}: la imagen cambió mientras Gemini la revisaba; se conserva aparte y no se instala.`);
            break;
          }
          if (activeImageFile === stagingImageFile && fs.existsSync(stagingImageFile)) {
            if (fs.existsSync(imageFile)) keepCopyOut(imageFile, povRejectDir);
            fs.renameSync(stagingImageFile, imageFile);
          }
          needFreshImage = false;
          activeImageFile = imageFile;
          if (shot.imageOnly) {
            files[shot.n] = imageFile;
            s2.imagePrompt = cleanFlowPrompt(shot.imagePrompt);
            save();
            return null;
          }
          if (shot.approvedImageMark) {
            const approvedNow = sceneFileMark(activeImageFile);
            if (!approvedNow || approvedNow !== shot.approvedImageMark) {
              return {
                ok: false,
                error: `Escena ${shot.n}: la imagen inicial cambió antes de animar; repite la revisión conjunta de las 7 imágenes.`,
              };
            }
          }
          s2.attempts += 1;
          save();
          const secs = Math.max(3, Math.min(15, Math.round(shot.seconds)));
          const fresh = path.join(outDir, `${base}.nuevo.mp4`);
          if (own && shotEngine === 'FLOW') {
            // Skeptic #1 & R2 #3: cap is 24 cr PER CLIP INCLUDING ALL RETRIES & PROMPT EDITS — read from persistent flowShotCredits ledger!
            // Skeptic head-flow-reroute R1 #1: for people scenes on attempts 1-2 via manual FLOW reroute, enforce strictly 0 cr
            // (Lower Priority only); paid Omni (<= 24 cr) remains reserved for attempt 3+ (attemptsDone >= 2)!
            const spentOnShot = getShotSpentCredits(shot.n);
            const remainingShotBudget = Math.max(0, FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO - spentOnShot);
            // Raydel (12/31 6:06 PM) + Skeptic R1 #3 + R2 #1: when VIDS monthly quota is exhausted, track Flow's own
            // 0-cr Lower Priority attempts (`flowFreeAttempts`) separately from prior Vids attempts so Flow ALWAYS
            // verifies a 0-cr Lower Priority attempt first before permitting Omni up to 24 cr/clip cumulative!
            const flowFreeTried = Number(s2.flowFreeAttempts || 0);
            const enforceZeroCrEarlyPeople = Boolean(
              shot.hasPeople && (spec.vidsQuotaExhausted === true ? flowFreeTried < 1 : s2.attempts - 1 < 2)
            );
            const effectiveShotBudget = enforceZeroCrEarlyPeople ? 0 : remainingShotBudget;
            spec.progress(
              `${label} · escena ${i + 1} de ${total}: Flow (9:16 · Lower Priority primero, saldo clip ${effectiveShotBudget}/${FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO} cr) crea el video (intento ${s2.attempts})…`,
              pctBase + 1
            );
            const fReady = await ensureOwnFlow();
            if (!('driver' in fReady)) {
              s2.attempts -= 1;
              save();
              return { ok: false, error: fReady.error, flowCreditsSpent: Number(state.flowCreditsSpent || 0) };
            }
            const drv = fReady.driver;
            const dm = await drv.ensureDirectPromptMode?.({
              projectUrl: flowProjectUrl,
              mode: 'video',
              preferLowerPriority: true,
              aspectRatio: '9:16',
            });
            if (dm && !dm.ok) {
              s2.attempts -= 1;
              save();
              return {
                ok: false,
                error: dm.reason || 'No se pudo confirmar modo directo Video en Flow: se detiene sin generar.',
                flowCreditsSpent: Number(state.flowCreditsSpent || 0),
              };
            }
            const checkVidBudget = (
              maxAllowed: number,
              extra: { point?: { x: number; y: number }; allowDisabledWhenEmpty?: boolean }
            ) =>
              typeof drv.verifyCreditsDisplayed === 'function'
                ? drv.verifyCreditsDisplayed({
                    maxCredits: maxAllowed,
                    requireLowerPriority: enforceZeroCrEarlyPeople,
                    requireVideoMode: true,
                    ...extra,
                  })
                : drv.verifyZeroCreditsDisplayed({ requireLowerPriority: true, ...extra });
            const vidBudget = await checkVidBudget(effectiveShotBudget, { allowDisabledWhenEmpty: true });
            if ('reason' in vidBudget) {
              s2.attempts -= 1;
              save();
              return { ok: false, error: vidBudget.reason, flowCreditsSpent: Number(state.flowCreditsSpent || 0) };
            }
            const observedPreCredits = Number(vidBudget.credits ?? 0);
            const useDirectGalleryVid =
              typeof drv.snapshotDirectGalleryKeys === 'function' &&
              typeof drv.waitAndDownloadNewDirectVideo1080p === 'function';
            // Skeptic #1: NEVER send a new direct-mode video order if a previous direct order is unresolved!
            if (useDirectGalleryVid && state.flowPendingDirectOrder) {
              s2.attempts -= 1;
              save();
              return {
                ok: false,
                error: `Hay un pedido directo previo sin resolver en este proyecto de Flow (${state.flowPendingDirectOrder.id}): se detiene sin enviar. Para destrabarlo, revisa la galería de Flow y limpia flowPendingDirectOrder en state.json.`,
                flowCreditsSpent: Number(state.flowCreditsSpent || 0),
              };
            }
            // Skeptic #4: in direct mode, explicitly attach & verify the approved opening image BEFORE paying/clicking!
            if (useDirectGalleryVid) {
              if (!activeImageFile || !fs.existsSync(activeImageFile)) {
                s2.attempts -= 1;
                save();
                return {
                  ok: false,
                  error: 'Falta la imagen inicial aprobada para adjuntar en Flow antes de animar: se detiene sin pagar.',
                  flowCreditsSpent: Number(state.flowCreditsSpent || 0),
                };
              }
              if (typeof drv.attachApprovedOpeningImageDirect === 'function') {
                const att = await drv.attachApprovedOpeningImageDirect(activeImageFile, { projectUrl: flowProjectUrl });
                if ('error' in att) {
                  s2.attempts -= 1;
                  save();
                  return { ok: false, error: att.error, flowCreditsSpent: Number(state.flowCreditsSpent || 0) };
                }
              }
            }
            // Skeptic #2: abort before sending if initial gallery snapshot fails!
            let beforeVidKeys: string[] = [];
            if (useDirectGalleryVid) {
              const snap = await drv.snapshotDirectGalleryKeys(flowProjectUrl);
              if ('error' in snap) {
                s2.attempts -= 1;
                save();
                return { ok: false, error: snap.error, flowCreditsSpent: Number(state.flowCreditsSpent || 0) };
              }
              beforeVidKeys = snap.keys;
              state.flowPendingDirectOrder = { id: `vid_${shot.n}_t${s2.attempts}`, kind: 'video', at: Date.now() };
              save();
            }
            const flowVidName = `Short_${shortTag}_Vid_${shot.n}_t${s2.attempts}`;
            const motion = `${vidPromptText} ${VIDEO_STABILITY_RULES} Vertical 9:16 portrait framing, no black bars.`;
            const vidOrder = useDirectGalleryVid
              ? motion
              : observedPreCredits === 0
                ? `Generate 1 vertical 9:16 video using Veo 3.1 - Lite [Lower Priority] (0 credits, Deep Thinking ON)${flowImgName ? ` using ${flowImgName} as the exact opening frame` : ''}. Exact media name: ${flowVidName}\n${motion}`
                : `Generate 1 vertical 9:16 video (Deep Thinking ON, max ${effectiveShotBudget} credits)${flowImgName ? ` using ${flowImgName} as the exact opening frame` : ''}. Exact media name: ${flowVidName}\n${motion}`;
            // Skeptic #2 & R2 #1: reserve & persist credit spend BEFORE the click; recalculate remaining budget BEFORE EVERY click and FORBID a 2nd paid click while a reservation is unresolved!
            let reservedCredits = 0;
            const prevRefuseCredits = drv.refuseCredits;
            let sendVid: Awaited<ReturnType<typeof drv.sendPromptAndWait>>;
            try {
              drv.refuseCredits = effectiveShotBudget <= 0;
              sendVid = await drv.sendPromptAndWait(vidOrder, {
                timeoutMs: 10 * 60 * 1000,
                shouldStop: spec.cancelled,
                maxTotalCredits: effectiveShotBudget,
                maxCreditsPerItem: effectiveShotBudget,
                preferDirectMode: true,
                beforeClickCheck: async (pt) => {
                  if (reservedCredits > 0) {
                    return {
                      ok: false,
                      credits: null,
                      reason: `Ya existe una reserva sin resolver de ${reservedCredits} créditos para la escena ${shot.n}: se prohíbe un segundo clic de pago.`,
                    };
                  }
                  const liveRemaining = enforceZeroCrEarlyPeople
                    ? 0
                    : Math.max(0, FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO - getShotSpentCredits(shot.n));
                  const res = await checkVidBudget(liveRemaining, pt ? { point: pt } : {});
                  if (res.ok && typeof res.credits === 'number' && res.credits > 0) {
                    reservedCredits = res.credits;
                    addShotSpentCredits(shot.n, reservedCredits);
                    save();
                  }
                  return res;
                },
              });
            } finally {
              drv.refuseCredits = prevRefuseCredits;
            }
            // Skeptic #2: release reserved credits & clear pending order ONLY when Flow confirms the order was NOT sent (sent === false).
            if (useDirectGalleryVid && sendVid.sent === false) {
              state.flowPendingDirectOrder = null;
              save();
            }
            if (reservedCredits > 0 && sendVid.sent === false) {
              addShotSpentCredits(shot.n, -reservedCredits);
              reservedCredits = 0;
              save();
            }
            if (sendVid.blocked) return { ok: false, error: sendVid.blockedReason || 'Google Flow pidió verificación en Chrome.', flowCreditsSpent: Number(state.flowCreditsSpent || 0) };
            if (drv.creditsRefused || drv.creditsExceededReason) {
              s2.attempts -= 1;
              save();
              return {
                ok: false,
                error: drv.creditsExceededReason || `Flow pidió más de ${remainingShotBudget} créditos restantes para este clip: se detuvo sin generar.`,
                flowCreditsSpent: Number(state.flowCreditsSpent || 0),
              };
            }
            // Skeptic R3 #1 + R4 #1: record the 0-cr Lower Priority attempt ONLY after positive confirmation (`sendVid.ok === true`)
            // so an uncertain or failed click NEVER unlocks paid Omni credits on the next attempt!
            if (enforceZeroCrEarlyPeople && sendVid.ok === true && sendVid.sent !== false && reservedCredits === 0) {
              s2.flowFreeAttempts = flowFreeTried + 1;
              save();
            }
            if (!sendVid.ok) {
              if (reservedCredits > 0) {
                // Despachador rule: NEVER resend a paid order after it was sent/reserved; stop cleanly with credits recorded!
                return {
                  ok: false,
                  error: `El pedido de pago (${reservedCredits} cr) en Flow no confirmó salida (${String(sendVid.error || 'sin respuesta').slice(0, 160)}): se detiene sin reenviar.`,
                  flowCreditsSpent: Number(state.flowCreditsSpent || 0),
                };
              }
              s2.reviews = [...(s2.reviews || []), { verdict: 'bad', summary: String(sendVid.error || 'Flow no devolvió el video').slice(0, 200), at: Date.now() }].slice(-6);
              save();
              continue;
            }
            if (reservedCredits > 0) {
              spec.progress(
                `${label} · escena ${i + 1} de ${total}: Flow generó el video (${reservedCredits} cr · acumulado en esta pieza: ${state.flowCreditsSpent} cr).`,
                pctBase + 2
              );
            }
            const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-own-flow-'));
            try {
              const dl = useDirectGalleryVid
                ? await drv.waitAndDownloadNewDirectVideo1080p(beforeVidKeys, dlDir, {
                    projectUrl: flowProjectUrl,
                    timeoutMs: 10 * 60 * 1000,
                    shouldStop: spec.cancelled,
                  })
                : await (async () => {
                    await drv.waitForMediaItemsReady([flowVidName], { projectUrl: flowProjectUrl, timeoutMs: 10 * 60 * 1000, shouldStop: spec.cancelled });
                    return drv.downloadVideo1080p(flowVidName, dlDir, { projectUrl: flowProjectUrl, timeoutMs: 5 * 60 * 1000, shouldStop: spec.cancelled });
                  })();
              if (!dl.ok || !('filePath' in dl) || !dl.filePath || !fs.existsSync(dl.filePath)) {
                const errText = String(('error' in dl && dl.error) || 'no se pudo descargar el video de Flow').slice(0, 200);
                if (useDirectGalleryVid || ('ambiguous' in dl && dl.ambiguous) || reservedCredits > 0) {
                  // Skeptic #1 & Despachador rule: keep flowPendingDirectOrder set and STOP immediately (never pick up a late card or resend a paid order!).
                  return {
                    ok: false,
                    error: reservedCredits > 0
                      ? `Pedido de pago (${reservedCredits} cr) sin tarjeta descargada (${errText}): se detiene sin reenviar.`
                      : errText,
                    flowCreditsSpent: Number(state.flowCreditsSpent || 0),
                  };
                }
                s2.reviews = [...(s2.reviews || []), { verdict: 'bad', summary: errText, at: Date.now() }].slice(-6);
                save();
                continue;
              }
              if (useDirectGalleryVid) {
                state.flowPendingDirectOrder = null;
                save();
              }
              fs.copyFileSync(dl.filePath, `${fresh}.tmp`);
              fs.renameSync(`${fresh}.tmp`, fresh);
            } finally {
              try {
                fs.rmSync(dlDir, { recursive: true, force: true });
              } catch {}
            }
          } else {
            const useVids = shotEngine === 'VIDS';
            if (isRunAborted()) {
              s2.attempts -= 1;
              save();
              return { ok: false, error: fatalAbortError || 'Parado.' };
            }
            spec.progress(`${label} · escena ${i + 1} de ${total}: ${useVids ? `Vids crea el video de ${secs} s` : 'Gemini crea el video'} (intento ${s2.attempts})…`, pctBase + 1);
            const motion = own ? `${vidPromptText} ${VIDEO_STABILITY_RULES}` : `${vidPromptText} ${POV_RULES}`;
            let povLane: { ok: boolean; busyReason: string; release: () => void } | null = null;
            if (useVids) {
              const waitDeadline = Date.now() + VIDS_TIMEOUT_MS;
              for (;;) {
                // Skeptic #3: check abort BEFORE acquiring a Vids slot
                if (isRunAborted()) {
                  s2.attempts -= 1;
                  save();
                  return { ok: false, error: fatalAbortError || 'Parado.' };
                }
                povLane = tryAcquireVidsLane(`pov:${spec.tid}:${shot.n}`, {
                  ignorePovActive: true,
                  groupKey: `pov:${spec.tid}`,
                  isAlive: () => isPovTidActive(spec.tid),
                });
                if (povLane.ok) {
                  // Skeptic #3: re-check abort immediately AFTER acquiring, releasing slot on abort
                  if (isRunAborted()) {
                    povLane.release();
                    povLane = null;
                    s2.attempts -= 1;
                    save();
                    return { ok: false, error: fatalAbortError || 'Parado.' };
                  }
                  break;
                }
                if (Date.now() >= waitDeadline) {
                  s2.attempts -= 1;
                  save();
                  return { ok: false, error: `Google Vids está ocupado (${povLane.busyReason}). Vuelve a intentarlo en unos minutos.` };
                }
                await new Promise((r) => setTimeout(r, 250));
              }
            }
            const vidsLimitNow = useVids ? vidsConcurrencyNow() : 1;
            const vidsFresh = useVids && vidsLimitNow > 1;
            let out: OrderOutcome;
            try {
              // Skeptic #3: re-check abort immediately BEFORE sending order (finally always releases povLane!)
              if (isRunAborted()) {
                s2.attempts -= 1;
                save();
                return { ok: false, error: fatalAbortError || 'Parado.' };
              }
              out = useVids
                ? await ask('VIDS', `Animate the attached image: it is the exact opening frame of this ${secs}-second ${own ? '' : 'first-person '}video. ${motion} Single continuous take: no cuts, no restart, no loop.`, [imageFile], VIDS_TIMEOUT_MS, {
                    durationSec: secs,
                    aspectRatio: isVertical ? '9:16' : '16:9',
                    freshDoc: vidsFresh,
                    maxConcurrent: vidsLimitNow,
                    vidsDocUrl: vidsFresh ? '' : vidsDocUrl,
                    vidsDocTitle: `Huellas · ${label} · ${spec.docId}${vidsFresh ? ` · #${shot.n}` : ''}`.slice(0, 90),
                  })
                : own
                ? await ask('VIDEO', `Attached image 1 is the exact opening frame of this video. ${motion}`, [imageFile], VIDEO_TIMEOUT_MS, {
                    aspectRatio: isVertical ? '9:16' : '16:9',
                  })
                : await ask('VIDEO', `Attached image 1 is the exact opening frame of this first-person video; image 2 is the reference of the person's own hands and clothes. ${motion}`, [imageFile, refFile], VIDEO_TIMEOUT_MS);
            } finally {
              povLane?.release();
            }
            if (!vidsFresh && out.vidsDocUrl && out.vidsDocUrl !== vidsDocUrl) {
              vidsDocUrl = out.vidsDocUrl;
              state.vidsDocUrl = vidsDocUrl;
              save();
            }
            if (isRunAborted()) {
              s2.attempts -= 1;
              save();
              return { ok: false, error: fatalAbortError || 'Parado.' };
            }
            if (!out.ok || !out.dataUrl) {
              if (useVids) deps.noteVidsIssue?.(String(out.error || 'Vids no devolvió el video'));
              const geminiCreateVideoBlocked =
                !useVids && /no se pudo activar\s+[«"']?create video[»"']?\s+en gemini/i.test(String(out.error || ''));
              if (isLimit(out) || geminiCreateVideoBlocked) {
                s2.attempts -= 1;
                save();
              }
              if (useVids && isLimit(out)) return { ok: false, error: `Vids llegó a su límite de uso («${String(out.error || '').slice(0, 120)}»). Cambia el Tráiler 3 a Gemini o vuelve a intentarlo más tarde.` };
              if (geminiCreateVideoBlocked) {
                return {
                  ok: false,
                  error: `Cuota diaria de video en Gemini agotada o «Create video» bloqueado (Create image sigue activo): «${String(out.error || '').slice(0, 140)}».`,
                };
              }
              if (isLimit(out)) return { ok: false, error: `Gemini llegó a su límite de uso («${String(out.error || '').slice(0, 120)}»). Vuelve a intentarlo más tarde.` };
              s2.reviews = [...(s2.reviews || []), { verdict: 'bad', summary: String(out.error || 'no devolvió el video').slice(0, 200), at: Date.now() }].slice(-6);
              save();
              if (isContentRefusalOutcome(out)) {
                const who = useVids ? 'Vids' : 'Gemini';
                const errMsg = `${who} rechazó el pedido por contenido («${String(out.error || '').slice(0, 140)}»); no se reintenta el mismo prompt.`;
                if (own) {
                  failed.set(shot.n, `Escena ${shot.n}: ${errMsg}`);
                  break;
                }
                return { ok: false, error: `Escena ${i + 1} del Tráiler 3: ${errMsg}` };
              }
              continue;
            }
            await writeMedia(outDir, `${base}.nuevo`, out.dataUrl, 'video');
          }
          if (own) {
            spec.progress(`${label} · escena ${i + 1} de ${total}: Gemini revisa el video…`, pctBase + 2);
            // Freeze content SHA-256 BEFORE calling Gemini so a concurrent swap never inherits approval.
            const freshMarkBefore = sceneFileMark(fresh);
            const seen = await reviewOwnScene(shot, fresh, activeImageFile);
            if (spec.cancelled()) return { ok: false, error: 'Parado.' };
            const review = typeof seen === 'string' ? { verdict: 'warn' as Verdict, cause: '' as const, summary: `no se pudo revisar (${seen.slice(0, 120)})`, unseen: true } : { ...seen, unseen: false };
            s2.reviews = [...(s2.reviews || []), { verdict: review.verdict, cause: review.cause, summary: review.summary, at: Date.now() }].slice(-6);
            if (shotEngine === 'VIDS') {
              if (review.unseen || review.verdict !== 'ok') {
                deps.noteVidsIssue?.(String(review.summary || `veredicto ${review.verdict}`));
              } else {
                deps.noteVidsSuccess?.();
              }
            }
            if (review.unseen) {
              // NEVER overwrite an existing scene with an unreviewed video: park as pending and retry review only.
              const pendingFile = path.join(outDir, `${base}.pendiente.mp4`);
              if (fs.existsSync(pendingFile)) keepCopyOut(pendingFile, path.join(dir, 'rechazados', spec.tid.replace(/[^a-zA-Z0-9_-]/g, '_')));
              fs.renameSync(fresh, pendingFile);
              s2.pendingFile = path.basename(pendingFile);
              s2.pendingMark = sceneFileMark(pendingFile);
              s2.pendingPromptMark = shotPromptMark(shot);
              s2.baseMarkAtPending = filesBefore;
              save();
              failed.set(shot.n, `Escena ${shot.n}: sin revisar por Gemini (${String(review.summary).slice(0, 120)}); se guarda aparte como pendiente y la anterior se conserva. Pulsa «Revisar con Gemini» para reintentar solo la revisión.`);
              break;
            }
            if (sceneFileMark(fresh) !== freshMarkBefore) {
              // Preserve the swapped file aside instead of deleting unknown content; discard only the verdict.
              keepCopyOut(fresh, povRejectDir);
              try {
                const kept = path.join(outDir, `${base}.cambiado_${Date.now()}.mp4`);
                fs.renameSync(fresh, kept);
              } catch {}
              failed.set(shot.n, `Escena ${shot.n}: el archivo cambió mientras Gemini lo revisaba; se guarda aparte y se descarta el veredicto.`);
              break;
            }
            if (review.verdict === 'bad') {
              const rejectDir = path.join(dir, 'rechazados', spec.tid.replace(/[^a-zA-Z0-9_-]/g, '_'));
              keepCopyOut(fresh, rejectDir);
              fs.rmSync(fresh, { force: true });
              if (review.cause === 'imagen') {
                needFreshImage = true;
                s2.imageChecks = 0;
              }
              save();
              continue;
            }
            // Somebody put this scene there meanwhile: theirs stays
            if (sceneFileMark(videoFile) !== filesBefore) {
              fs.rmSync(fresh, { force: true });
              failed.set(shot.n, `Escena ${shot.n}: alguien puso su archivo mientras se creaba; se queda el suyo.`);
              break;
            }
            if (filesBefore) keepCopyOut(videoFile, path.join(dir, 'rechazados', spec.tid.replace(/[^a-zA-Z0-9_-]/g, '_')));
            fs.renameSync(fresh, videoFile);
            delete s2.pendingFile;
            delete s2.pendingMark;
            delete s2.pendingPromptMark;
            delete s2.baseMarkAtPending;
            s2.done = true;
            s2.seconds = await videoSeconds(videoFile);
            // Re-verify the installed file still matches the EXACT content hash reviewed by Gemini before saving verdict.
            if (!noteOwnVerdict(shot, videoFile, freshMarkBefore, review)) {
              failed.set(shot.n, `Escena ${shot.n}: el archivo cambió justo después de instalarse; sin veredicto.`);
              break;
            }
            files[shot.n] = videoFile;
            break;
          }
          // ---- review with frames ----
          spec.progress(`${label} · escena ${i + 1} de ${total}: Gemini revisa el video (manos, objetos, mirada)…`, pctBase + 2);
          const dur = await videoSeconds(fresh);
          const povFramesDir = path.join(dir, 'fotogramas', spec.tid.replace(/[^a-zA-Z0-9_-]/g, '_'), `pov_${shot.n}`);
          const frames = await reviewFrames(deps.ffmpegPath(), fresh, povFramesDir, runBackgroundProcess, { durationSec: dur || secs });
          const povTimes = frames.flatMap((f) => f.times || [f.t]);
          let rev: OrderOutcome;
          try {
            rev = await ask('REVIEW', povReviewPrompt(shot, spec.person, povTimes, Math.round(dur || secs)), [fresh, imageFile, refFile, ...frames.map((f) => f.file)], REVIEW_TIMEOUT_MS);
          } finally {
            try {
              fs.rmSync(povFramesDir, { recursive: true, force: true });
            } catch {}
          }
          if (isRunAborted()) return { ok: false, error: fatalAbortError || 'Parado.' };
          const review = rev.ok && rev.text ? { ...parseReview(rev.text), at: Date.now() } : { verdict: 'warn' as Verdict, cause: '' as const, objects: '', people: '', summary: `sin revisión (${String(rev.error || 'sin respuesta').slice(0, 120)})`, at: Date.now() };
          s2.reviews = [...(s2.reviews || []), review].slice(-6);
          // Skeptic #2: report Vids adaptive verdict IMMEDIATELY before any bad-verdict return or continue!
          if (shotEngine === 'VIDS') {
            if (!rev.ok || !rev.text || review.verdict !== 'ok') {
              deps.noteVidsIssue?.(String(review.summary || `veredicto ${review.verdict}`));
            } else {
              deps.noteVidsSuccess?.();
            }
          }
          // the fault is in its picture and the picture's two tries are used (12/18/2026): another video from it fails
          // the same way. The Tráiler 3 «stops and tells» (the user's decision for it): the shot is not used; its video
          // and its picture go to «rechazados», so the next «Vista previa» starts from a new picture
          if (review.verdict === 'bad' && review.cause === 'imagen' && (s2.imageCheck?.gaveUp || (Number(s2.imageChecks) || 0) >= MAX_IMAGE_CHECKS)) {
            keepCopyOut(fresh, povRejectDir);
            fs.rmSync(fresh, { force: true });
            keepCopyOut(imageFile, povRejectDir);
            fs.rmSync(imageFile, { force: true });
            save();
            return {
              ok: false,
              error: `La escena ${i + 1} del Tráiler 3 sigue mal por su primer fotograma tras ${MAX_IMAGE_CHECKS} imágenes («${String(review.summary).slice(0, 160)}»). Se paró el tráiler; el video y la imagen quedaron aparte, y al volver a pulsar «Vista previa» se dibuja una imagen nueva.`,
            };
          }
          if (review.verdict === 'bad') {
            // kept apart for comparing; the picture is made again when the fault was already in it
            const rejectDir = path.join(dir, 'rechazados', spec.tid.replace(/[^a-zA-Z0-9_-]/g, '_'));
            keepCopyOut(fresh, rejectDir);
            fs.rmSync(fresh, { force: true });
            if (review.cause === 'imagen') fs.rmSync(imageFile, { force: true });
            save();
            continue;
          }
          fs.renameSync(fresh, videoFile);
          s2.done = true;
          s2.seconds = dur;
          s2.verdict = review.verdict;
          save();
          files[shot.n] = videoFile;
          break;
        }
        return null;
      };

      // Skeptic #1: parallelize ONLY pure VIDS runs (never FLOW, even if one scene has hasPeople: true).
      const canParallelizeVidsShots =
        Boolean(own) &&
        total > 1 &&
        spec.engine === 'VIDS' &&
        !spec.shots.every((s) => s.reviewOnly);

      const cancelOrdersForPov = (tid: string, reason = 'Parado.') => {
        const povTag = `pov:${tid}`;
        for (const [id, w] of Array.from(pendingOrders.entries())) {
          if (w.ownerTag !== povTag) continue;
          clearTimeout(w.timer);
          pendingOrders.delete(id);
          deps.dropGeminiOrder(id);
          w.resolve({ ok: false, error: reason });
        }
        pumpGeminiMediaQueue();
      };
      if (canParallelizeVidsShots) {
        let nextIdx = 0;
        let inFlight = 0;
        let fatalResult: PovRunResult | null = null;
        await new Promise<void>((resolvePool) => {
          const pump = () => {
            if (fatalResult || spec.cancelled()) {
              if (inFlight === 0) resolvePool();
              return;
            }
            const cap = Math.max(1, Math.min(3, vidsConcurrencyNow()));
            while (!fatalResult && !spec.cancelled() && nextIdx < total && inFlight < cap) {
              const idx = nextIdx++;
              inFlight += 1;
              processShot(idx)
                .then((res) => {
                  if (res && !fatalResult) {
                    fatalResult = res;
                    fatalAbortError = 'error' in res ? res.error : 'Parado.';
                    // Skeptic R2 #1: immediately cancel sibling orders in pendingOrders so extension order-alive returns false!
                    cancelOrdersForPov(spec.tid, fatalAbortError);
                  }
                })
                .catch((err: any) => {
                  if (!fatalResult) {
                    const msg = `Tráiler 3: ${String(err?.message || err).slice(0, 300)}`;
                    fatalResult = { ok: false, error: msg };
                    fatalAbortError = msg;
                    cancelOrdersForPov(spec.tid, msg);
                  }
                })
                .finally(() => {
                  inFlight -= 1;
                  if (inFlight === 0 && (nextIdx >= total || fatalResult || spec.cancelled())) {
                    resolvePool();
                  } else {
                    pump();
                  }
                });
            }
            if (inFlight === 0 && nextIdx >= total) resolvePool();
          };
          pump();
        });
        if (fatalResult) return fatalResult;
      } else {
        for (let i = 0; i < total; i++) {
          const res = await processShot(i);
          if (res) return res;
        }
      }
      const warnings = [...warningOf.entries(), ...failed.entries()].sort((x, y) => x[0] - y[0]).map(([, w]) => w);
      const totalCreditsSpent = Number(state.flowCreditsSpent || 0);
      const creditSuffix = totalCreditsSpent > 0 ? ` (${totalCreditsSpent} cr en Flow)` : '';
      spec.progress(
        warnings.length
          ? `${label}: escenas terminadas${creditSuffix} (${warnings.length} con aviso: ${warnings[0]})`
          : `${label}: todas las escenas listas${creditSuffix}.`,
        99
      );
      for (const w of warnings) console.log(`[Tráiler 3] ${spec.tid} ⚠️ ${w}`);
      return {
        ok: true,
        files,
        ...(warnings.length ? { warnings } : {}),
        ...(totalCreditsSpent > 0 ? { flowCreditsSpent: totalCreditsSpent } : {}),
      };
      } finally {
        if (flowDriver) {
          try {
            flowDriver.close();
          } catch {}
          flowDriver = null;
        }
        flowLaneClaim?.release?.();
        flowLaneClaim = null;
      }
    } catch (e: any) {
      return { ok: false, error: `Tráiler 3: ${String(e?.message || e).slice(0, 300)}` };
    } finally {
      if (povActiveByEngine.get(povEngine)?.tid === spec.tid) {
        povActiveByEngine.delete(povEngine);
        if (povActiveByEngine.size === 0) parallelSessionActive = false;
      }
    }
  }

  return {
    /** Is a production (references, images, clips) running right now, for any documentary? */
    anyRunning,
    /** Live state of documentary, short, and Gemini media lane for GET /api/three-lane/status. */
    liveLaneState: () => ({
      activeDocId: activeDocId || null,
      povActiveTid: firstPovActiveTid() || null,
      povActiveByEngine: {
        FLOW: povActiveByEngine.get('FLOW')?.tid || null,
        VIDS: povActiveByEngine.get('VIDS')?.tid || null,
        GEMINI: povActiveByEngine.get('GEMINI')?.tid || null,
      },
      geminiMediaOwner: geminiMediaOwner || null,
    }),
    /** Makes (or finds already made) the first-person shots of a «Tú estás ahí» trailer. */
    runPovShots,
    /** Stops the shots of a «Tú estás ahí» trailer: strictly only this short's orders are let go! */
    stopPovShots(tid: string) {
      if (!isPovTidActive(tid)) return;
      const povTag = `pov:${tid}`;
      for (const [id, w] of Array.from(pendingOrders.entries())) {
        if (w.ownerTag !== povTag) continue;
        clearTimeout(w.timer);
        pendingOrders.delete(id);
        deps.dropGeminiOrder(id);
        w.resolve({ ok: false, error: 'Parado.' });
      }
      pumpGeminiMediaQueue();
    },
    /**
     * The extension's background started again. The orders it had taken before are lost: all of them after a reload
     * of the extension (`fresh`: the scripts in its tabs are cut off), only the Vids clips after Chrome woke the
     * background up (their driver lives there). They are settled as `restarted` and asked again at once, instead of
     * waiting for the time-out. Returns how many.
     */
    onExtensionRestart(info: { startedAt: number; fresh: boolean }): number {
      let n = 0;
      for (const [commandId, waiting] of Array.from(pendingOrders.entries())) {
        const claimedAt = Number(deps.orderClaimedAt ? deps.orderClaimedAt(commandId) : 0) || 0;
        if (!claimedAt || claimedAt > info.startedAt) continue;
        if (!info.fresh && waiting.kind !== 'VIDS') continue;
        if (settle(commandId, { ok: false, restarted: true, error: 'La extensión de Chrome se reinició a mitad del pedido.' })) n++;
      }
      return n;
    },
    /**
     * Orders of the production in the extension's hands right now ('' = none): a reload of the extension waits for
     * them. Orders still in the queue are not counted: the reloaded extension takes them.
     */
    flowAwaitsOwner,
    hasLiveOrder: (commandId: string): boolean => pendingOrders.has(String(commandId)),
    busyReason(): string {
      const taken = Array.from(pendingOrders.entries())
        .filter(([commandId]) => Number(deps.orderClaimedAt ? deps.orderClaimedAt(commandId) : 0) > 0)
        .map(([, w]) => w.kind);
      return taken.length ? `producción automática (${taken.join(', ')})` : '';
    },
    /** remote-stage-result for the review questions: true when the answer belonged to this module. */
    handleRemoteResult(body: any): boolean {
      if (Number(body?.stageNumber) !== GEMINI_PROD_REVIEW_STAGE) return false;
      if (body?.isPartialContinuation) return true;
      const commandId = String(body?.remoteCommandId || '').trim();
      const text = String(body?.text || '');
      const t = text.trim();
      const isAudit = Boolean(pendingOrders.get(commandId)?.auditPrompt);
      const looksLikeAudit =
        isAudit &&
        (/^(?:\s*(?:[-*•]\s*)?(?:\*\*|#{1,3}\s*))?(?:COMPROBACI[OÓ]N(?:\s+\d+)?|SOSPECHA(?:\s+\d+)?|VEREDICTO|LIMPIO|MARCAR|LUZ_VELA)\b/im.test(t) ||
          /^\s*(?:[-*•]\s*)?(?:\*\*)?NINGUNA(?:\*\*)?\s*(?:[.:—–-]|$)/im.test(t));
      const looksLikeReview = /VEREDICTO/i.test(t) || /Objetos\s*:/i.test(t) || looksLikeAudit;
      if (body?.rateLimited === true) settle(commandId, { ok: false, limit: true, error: 'Gemini cortó por su límite de uso.' });
      else if (body?.failed === true) settle(commandId, { ok: false, error: String(body?.error || 'Error en Gemini Web.').slice(0, 300) });
      else if (!looksLikeReview && LIMIT_RE.test(t)) settle(commandId, { ok: false, limit: true, error: t.slice(0, 300) });
      else if (isAudit ? ((!looksLikeReview && GEMINI_ERROR_RE.test(t)) || t.length === 0) : (!looksLikeReview && (GEMINI_ERROR_RE.test(t) || t.length < 200))) {
        settle(commandId, { ok: false, error: t.slice(0, 300) || 'Gemini respondió vacío.' });
      } else settle(commandId, { ok: true, text });
      return true;
    },
  };
}
