/**
 * P6.1 (final-plan.md §2.6, §4.3, §4.9, P6.1): server-side helpers for client ops on `POST /api/docs/:id/tx`.
 *
 * Pure and unit-testable (zero imports from server.ts):
 * - Mirror derivations (`TEMA_VIDEO <-> topic`, ..., `DURACION_CLIP_1 <-> clip1DurationSeconds`) + `mirror-mismatch`.
 * - Legacy stamps (`FIELD_CLEARED_AT_*`, `PROMPTS_RESTORED_AT`, `CAPTION_SETTINGS_UPDATED_AT`, `STAGE1_CLEARED_AT`).
 * - Flow engine derivation (`flowVideoEngine` -> clips `flowClipEngine` + `[Model: ...]` tag + `operationalHeader`).
 * - `splice` op with exact `prevHash` and optional `afterHash`.
 * - `legacySet` op applying §2.10 stale-echo filter (from `srcRev`) followed by the same per-container merges PUT uses.
 * - Read-only cross-doc ownership validation (`foreign-clip`, `foreign-voice`, `duplicate-design`, `foreign-folder`).
 * - `AutoVsUserGuard` (`auto-over-user` direct + keyed-collection membership 24 h window; `auto-loop` >4 changes from >=2 lineages in 10 min -> 1 h block).
 * - `stored` diff builder and `catchUp` journal slice builder (2 MB cap -> `{ refetch: true }`).
 */
import { hashValue } from '../../src/sync/core/canonical';
import { getLeafValue, isPlainObject, type LeafOp } from '../../src/sync/core/leaves';
import { CLIPS_FIELD, KEYED_FIELDS, pathKey, type Path } from '../../src/sync/core/paths';
import { parseRawClipsText } from '../../src/sync/core/rawLines';
import { checkStaleEcho, DROP_REASONS, keepCurrentAt, type EchoIndex } from '../../src/sync/core/staleEcho';
import { isLocked, sameValue, type GroupIntent, type GroupReason } from '../../src/sync/core/validate';
import { mergeClipFaces, mergeDocGraphicsAuto, mergeDocGraphicsLists } from '../../src/utils/docGraphics';
import {
  docGraphicsDesignOf,
  docGraphicsDesignSignature,
  mergeDocGraphicsDesign,
  normalizeDocGraphicsDesign,
} from '../../src/utils/docGraphicsDesign';
import {
  sanitizeOperationalHeaderCore,
  type FlowOperationalEngine,
} from '../../src/utils/operationalHeader';
import { isPositionalBrollFileName } from '../foreignClipsGuard';
import { AutoLoopTracker } from './clientShadow';
import type { LeafIndex, LeafIndexEntry } from './index';
import type { JournalLine } from './journal';

type AnyObj = Record<string, unknown>;

export const AUTO_OVER_USER_WINDOW_MS = 24 * 3600 * 1000;
export const AUTO_LOOP_BLOCK_MS = 60 * 60 * 1000;
export const CATCH_UP_MAX_BYTES = 2 * 1024 * 1024;
const MAX_LOOP_BLOCKS = 2000;

export const LEGACY_TOMBSTONED_FIELDS = [
  'deepResearchResult',
  'deepResearchPrompt',
  'sectionsStructure',
  'voiceoverScript',
  'correctedSrt',
  'thumbnailPrompt',
  'thumbnailTextOverlay',
  'rawReferencePrompts',
  'clip1OptionsRaw',
  'clip1Line1LocationTime',
  'clip1Line2Hook',
  'rawClipsText',
  'rawSunoText',
  'rawYoutubeMetadata',
  'rawFacebookMetadata',
  'pinnedComment',
  'youtubeTags',
  'publishTitle',
] as const;

export const MIRROR_PAIRS: ReadonlyArray<{
  pcKey: string;
  docKey: string;
  numericDoc?: boolean;
}> = [
  { pcKey: 'TEMA_VIDEO', docKey: 'topic' },
  { pcKey: 'LUGAR_HISTORICO', docKey: 'historicalLocation' },
  { pcKey: 'TIEMPO_EPOCA', docKey: 'historicalTime' },
  { pcKey: 'TIPOLOGIA_VIDEO', docKey: 'typology' },
  { pcKey: 'GEMINI_CHAT_URL', docKey: 'geminiChatUrl' },
  { pcKey: 'GEMINI_DEEP_RESEARCH_CHAT_URL', docKey: 'geminiDeepResearchChatUrl' },
  { pcKey: 'DURACION_CLIP_1', docKey: 'clip1DurationSeconds', numericDoc: true },
];

export const LEGACY_SET_CONTAINERS: ReadonlySet<string> = new Set([
  'clips',
  'docGraphics',
  'docGraphicsAuto',
  'clipFaces',
  'docGraphicsDesign',
  'timelineSettings',
  'references',
  'sunoTracks',
  'audioTracks',
]);

export interface ExplicitOpTouch {
  path: Path;
  op: 'set' | 'del' | 'line' | 'setLine' | 'splice' | 'legacySet' | 'insert' | 'remove' | 'order';
}

export interface LegacyMergers {
  /** Injected from server.ts: mergeServerClipsPreservingAuthored + manual 9:16 reframe rule. */
  mergeClips?: (
    incoming: unknown,
    currentDoc: AnyObj,
    opts: { allowExplicitClear: boolean; engine?: FlowOperationalEngine }
  ) => unknown;
}

export interface LegacySetContext {
  docId: string;
  currentRev: number;
  firstBootSeq?: number;
  index?: LeafIndex;
  docAtRev?: (id: string, rev: number, opts?: { paths?: Path[] }) => { doc: AnyObj | null; exact: boolean; beyondHorizon?: boolean };
  mergers?: LegacyMergers;
}

// -------------------------------------------------------------------------------------------------------------------
// 1. Mirror derivations (§2.6 step 6)
// -------------------------------------------------------------------------------------------------------------------

function normStr(v: unknown): string {
  return v === undefined || v === null ? '' : String(v);
}

function mirrorPairMatches(pcVal: unknown, docVal: unknown, numericDoc?: boolean): boolean {
  if (numericDoc) {
    const ps = normStr(pcVal).trim();
    const dn = docVal === undefined || docVal === null || docVal === '' ? NaN : Number(docVal);
    if (!ps && Number.isNaN(dn)) return true;
    const pn = ps ? Number(ps) : NaN;
    return Number.isFinite(pn) && Number.isFinite(dn) && pn === dn;
  }
  return normStr(pcVal) === normStr(docVal);
}

export function applyMirrorDerivations(
  current: AnyObj,
  working: AnyObj,
  touches: ReadonlyArray<ExplicitOpTouch>,
  opts: { checkConflicts?: boolean; index?: LeafIndex; docId?: string } = {}
):
  | { ok: true; doc: AnyObj }
  | { ok: false; reason: 'mirror-mismatch' }
  | { ok: false; reason: 'prev'; conflict: { path: Path; current: unknown; currentHash: string } } {
  const touchedTop = new Set<string>();
  const touchedPc = new Set<string>();
  for (const t of touches) {
    if (t.path.length === 1 && typeof t.path[0] === 'string') touchedTop.add(t.path[0]);
    if (t.path.length === 2 && t.path[0] === 'promptConfig' && typeof t.path[1] === 'string') {
      touchedPc.add(t.path[1]);
    }
  }
  let nextDoc = working;
  let nextPc: AnyObj | null = null;
  const ensurePc = () => {
    if (!nextPc) nextPc = isPlainObject(nextDoc.promptConfig) ? { ...(nextDoc.promptConfig as AnyObj) } : {};
    return nextPc;
  };
  const checkConflicts = opts.checkConflicts !== false;
  const origPc = isPlainObject(current.promptConfig) ? (current.promptConfig as AnyObj) : {};
  // Distinguish "never existed" from "existed earlier and was deliberately cleared/emptied".
  const wasEverClearedOrPresent = (targetPath: Path, docKey?: string): boolean => {
    if (docKey && Number(origPc[`FIELD_CLEARED_AT_${docKey}`] || 0) > 0) return true;
    if (opts.index && opts.docId && opts.index.entries(opts.docId, targetPath).length > 0) return true;
    return false;
  };
  for (const pair of MIRROR_PAIRS) {
    const pcTouched = touchedPc.has(pair.pcKey);
    const docTouched = touchedTop.has(pair.docKey);
    if (!pcTouched && !docTouched) continue;
    const curPc = isPlainObject(nextDoc.promptConfig) ? (nextDoc.promptConfig as AnyObj) : {};
    const pcVal = curPc[pair.pcKey];
    const docVal = nextDoc[pair.docKey];
    if (pcTouched && docTouched) {
      if (!mirrorPairMatches(pcVal, docVal, pair.numericDoc)) {
        return { ok: false, reason: 'mirror-mismatch' };
      }
      continue;
    }
    if (pcTouched) {
      const origPcVal = origPc[pair.pcKey];
      const origDocVal = current[pair.docKey];
      const hasOrigDoc = origDocVal !== undefined && origDocVal !== null && String(origDocVal).trim() !== '';
      const docPreviouslyExisted = !hasOrigDoc && wasEverClearedOrPresent([pair.docKey], pair.docKey);
      if (
        checkConflicts &&
        (hasOrigDoc || docPreviouslyExisted) &&
        !mirrorPairMatches(origPcVal, origDocVal, pair.numericDoc) &&
        !mirrorPairMatches(pcVal, origDocVal, pair.numericDoc)
      ) {
        return {
          ok: false,
          reason: 'prev',
          conflict: { path: [pair.docKey], current: origDocVal, currentHash: hashValue(origDocVal) },
        };
      }
      if (pair.numericDoc) {
        const s = normStr(pcVal).trim();
        const n = s ? Number(s) : NaN;
        if (!s) {
          if (nextDoc[pair.docKey] !== undefined) {
            nextDoc = { ...nextDoc };
            delete nextDoc[pair.docKey];
          }
        } else if (Number.isFinite(n)) {
          nextDoc = { ...nextDoc, [pair.docKey]: n };
        } else {
          return { ok: false, reason: 'mirror-mismatch' };
        }
      } else {
        if (pcVal === undefined) {
          if (nextDoc[pair.docKey] !== undefined) {
            nextDoc = { ...nextDoc };
            delete nextDoc[pair.docKey];
          }
        } else {
          nextDoc = { ...nextDoc, [pair.docKey]: String(pcVal) };
        }
      }
    } else if (docTouched) {
      const origPcVal = origPc[pair.pcKey];
      const origDocVal = current[pair.docKey];
      const hasOrigPc = origPcVal !== undefined && origPcVal !== null && String(origPcVal).trim() !== '';
      const pcPreviouslyExisted = !hasOrigPc && wasEverClearedOrPresent(['promptConfig', pair.pcKey]);
      if (
        checkConflicts &&
        (hasOrigPc || pcPreviouslyExisted) &&
        !mirrorPairMatches(origPcVal, origDocVal, pair.numericDoc) &&
        !mirrorPairMatches(origPcVal, docVal, pair.numericDoc)
      ) {
        return {
          ok: false,
          reason: 'prev',
          conflict: { path: ['promptConfig', pair.pcKey], current: origPcVal, currentHash: hashValue(origPcVal) },
        };
      }
      const pc = ensurePc();
      if (docVal === undefined || docVal === null || docVal === '') {
        delete pc[pair.pcKey];
      } else if (pair.numericDoc) {
        const n = Number(docVal);
        if (!Number.isFinite(n)) return { ok: false, reason: 'mirror-mismatch' };
        pc[pair.pcKey] = String(n);
      } else {
        pc[pair.pcKey] = String(docVal);
      }
    }
  }
  if (nextPc) {
    nextDoc = { ...nextDoc, promptConfig: nextPc };
  }
  return { ok: true, doc: nextDoc };
}

// -------------------------------------------------------------------------------------------------------------------
// 2. Legacy stamps (§2.6 step 6)
// -------------------------------------------------------------------------------------------------------------------

const AUTO_SKELETON_RE =
  /\((?:Ruta Principal(?:\s+Completa)?|Arco Integral|Tema Central)[^)]*\)|Authentic historical visual scene for|Create an image of a .* shot in \(Ruta Principal|Create an image of escena cinematogr[aá]fica documental correspondiente a:|depicting the historical documentary scene with dramatic cinematic lighting, historical accuracy, photorealistic 8k film still/i;

function isTier2Raw(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const entries = parseRawClipsText(raw);
  if (!entries) return !AUTO_SKELETON_RE.test(raw);
  const body = entries.filter((e) => e.key !== '@header').map((e) => e.text).join('\n').trim();
  return Boolean(body) && !AUTO_SKELETON_RE.test(body);
}

function clipPromptSig(clips: unknown): string {
  if (!Array.isArray(clips)) return '';
  return JSON.stringify(clips.map((c: any) => [c?.clipNumber, c?.id, c?.imagePrompt || '', c?.videoPrompt || '']));
}

function hasRealAuthoredClip(clips: unknown): boolean {
  if (!Array.isArray(clips)) return false;
  return clips.some((c: any) => {
    const img = String(c?.imagePrompt || '').trim();
    const vid = String(c?.videoPrompt || '').trim();
    if (!img && !vid) return false;
    return !AUTO_SKELETON_RE.test(img) && !AUTO_SKELETON_RE.test(vid);
  });
}

export function applyLegacyStampDerivations(
  current: AnyObj,
  working: AnyObj,
  touches: ReadonlyArray<ExplicitOpTouch>,
  intent: GroupIntent,
  now: number
): AnyObj {
  const touchedTop = new Set<string>();
  const touchedPc = new Set<string>();
  for (const t of touches) {
    if (t.path.length === 1 && typeof t.path[0] === 'string') touchedTop.add(t.path[0]);
    if (t.path.length === 2 && t.path[0] === 'promptConfig' && typeof t.path[1] === 'string') {
      touchedPc.add(t.path[1]);
    }
  }
  const clearSet = new Set((intent.clear || []).map(String));
  const stamps: Record<string, string> = {};
  const nowStr = String(now);

  for (const f of LEGACY_TOMBSTONED_FIELDS) {
    if (!touchedTop.has(f)) continue;
    const stampKey = `FIELD_CLEARED_AT_${f}`;
    if (touchedPc.has(stampKey)) continue;
    const prevVal = normStr(current[f]).trim();
    const nextVal = normStr(working[f]).trim();
    if (!nextVal && prevVal) {
      stamps[stampKey] = nowStr;
    } else if (nextVal && !prevVal) {
      stamps[stampKey] = '0';
    }
  }

  // PROMPTS_RESTORED_AT when real authored prompts arrive or change (not on explicit clear)
  const rawChanged =
    isTier2Raw(working.rawClipsText) &&
    working.rawClipsText !== current.rawClipsText &&
    !clearSet.has('rawClipsText');
  const clipsChanged =
    hasRealAuthoredClip(working.clips) &&
    clipPromptSig(working.clips) !== clipPromptSig(current.clips) &&
    !clearSet.has('clips') &&
    !clearSet.has('rawClipsText');
  if (rawChanged || clipsChanged) {
    if (!touchedPc.has('PROMPTS_RESTORED_AT')) stamps.PROMPTS_RESTORED_AT = nowStr;
    if (!touchedPc.has('FIELD_CLEARED_AT_rawClipsText')) stamps.FIELD_CLEARED_AT_rawClipsText = '0';
  }

  // CAPTION_SETTINGS_UPDATED_AT when any CAPTION_* key changes
  if (!touchedPc.has('CAPTION_SETTINGS_UPDATED_AT')) {
    const curPc = isPlainObject(current.promptConfig) ? (current.promptConfig as AnyObj) : {};
    const nxtPc = isPlainObject(working.promptConfig) ? (working.promptConfig as AnyObj) : {};
    const allCapKeys = new Set(
      [...Object.keys(curPc), ...Object.keys(nxtPc)].filter(
        (k) => k.startsWith('CAPTION_') && k !== 'CAPTION_SETTINGS_UPDATED_AT'
      )
    );
    for (const k of allCapKeys) {
      if (!sameValue(curPc[k], nxtPc[k])) {
        stamps.CAPTION_SETTINGS_UPDATED_AT = nowStr;
        break;
      }
    }
  }

  // STAGE1_CLEARED_AT on explicit stage1 clear
  if (
    !touchedPc.has('STAGE1_CLEARED_AT') &&
    (intent.stage1Clear === true || (clearSet.has('deepResearchResult') && clearSet.has('sectionsStructure')))
  ) {
    stamps.STAGE1_CLEARED_AT = nowStr;
  }

  if (!Object.keys(stamps).length) return working;
  const basePc = isPlainObject(working.promptConfig) ? (working.promptConfig as AnyObj) : {};
  return { ...working, promptConfig: { ...basePc, ...stamps } };
}

// -------------------------------------------------------------------------------------------------------------------
// 3. Flow engine derivation (§2.6 step 6, G9)
// -------------------------------------------------------------------------------------------------------------------

function isValidFlowEngine(v: unknown): v is FlowOperationalEngine {
  return (
    v === 'HYBRID_PEOPLE_OMNI_REST_LOWER' ||
    v === 'VEO_3_1_LITE_LOWER_PRIORITY' ||
    v === 'OMNI_1_1_FLASH'
  );
}

function modelTagForEngine(engine: FlowOperationalEngine): string {
  return engine === 'VEO_3_1_LITE_LOWER_PRIORITY'
    ? 'Veo 3.1 - Lite [Lower Priority]'
    : 'Omni 1.2 Flash';
}

export function applyFlowEngineDerivation(
  current: AnyObj,
  working: AnyObj,
  touches: ReadonlyArray<ExplicitOpTouch>
): AnyObj {
  const nextEng = working.flowVideoEngine;
  if (!isValidFlowEngine(nextEng) || nextEng === current.flowVideoEngine) return working;
  if (isLocked(current)) return working;
  const touchedClips = touches.some((t) => t.path[0] === CLIPS_FIELD);
  const touchedHeader = touches.some((t) => t.path.length === 1 && t.path[0] === 'operationalHeader');
  let nextDoc = working;
  if (!touchedHeader && typeof nextDoc.operationalHeader === 'string' && nextDoc.operationalHeader.trim()) {
    const cleanHeader = sanitizeOperationalHeaderCore(nextDoc.operationalHeader, nextEng);
    if (cleanHeader !== nextDoc.operationalHeader) {
      nextDoc = { ...nextDoc, operationalHeader: cleanHeader };
    }
  }
  if (!touchedClips && Array.isArray(nextDoc.clips) && nextDoc.clips.length > 0) {
    // Explicitly match ONLY recognized video-engine tags so `[Model: Nano Banana 3]` is never rewritten.
    const hasTagRe =
      /\[Model:[ \t]*(?:Omni[ \t]*1\.[12][ \t]*Flash|Veo[ \t]*3\.1(?:[ \t]*-[ \t]*Lite[ \t]*\[Lower[ \t]*Priority\])?|Lower[ \t]*Priority)[ \t]*\]/i;
    const tagReplaceRe =
      /\[Model:[ \t]*(?:Omni[ \t]*1\.[12][ \t]*Flash|Veo[ \t]*3\.1(?:[ \t]*-[ \t]*Lite[ \t]*\[Lower[ \t]*Priority\])?|Lower[ \t]*Priority)[ \t]*\]/gi;
    const targetTag = `[Model: ${modelTagForEngine(nextEng)}]`;
    let changed = false;
    const nextClips = (nextDoc.clips as AnyObj[]).map((c) => {
      if (!c || typeof c !== 'object' || c.isStaticBroll) return c;
      let clipChanged = false;
      const copy: AnyObj = { ...c };
      if (nextEng === 'HYBRID_PEOPLE_OMNI_REST_LOWER') {
        if ('flowClipEngine' in copy && copy.flowClipEngine !== undefined) {
          delete copy.flowClipEngine;
          clipChanged = true;
        }
      } else if (copy.flowClipEngine !== nextEng) {
        copy.flowClipEngine = nextEng;
        clipChanged = true;
      }
      if (typeof copy.videoPrompt === 'string' && copy.videoPrompt.trim()) {
        if (nextEng === 'VEO_3_1_LITE_LOWER_PRIORITY' || nextEng === 'OMNI_1_1_FLASH') {
          const updatedPrompt = hasTagRe.test(copy.videoPrompt)
            ? copy.videoPrompt.replace(tagReplaceRe, targetTag)
            : `${copy.videoPrompt.trimEnd()} ${targetTag}`;
          if (updatedPrompt !== copy.videoPrompt) {
            copy.videoPrompt = updatedPrompt;
            clipChanged = true;
          }
        }
      }
      if (clipChanged) changed = true;
      return clipChanged ? copy : c;
    });
    if (changed) nextDoc = { ...nextDoc, clips: nextClips };
  }
  return nextDoc;
}

// -------------------------------------------------------------------------------------------------------------------
// 4. `splice` op (§2.8, P6.1)
// -------------------------------------------------------------------------------------------------------------------

export interface SpliceOpFields {
  prevHash?: string;
  start?: number;
  deleteCount?: number;
  insert?: string;
  afterHash?: string;
}

export function applySpliceOp(
  currentValue: unknown,
  op: SpliceOpFields
):
  | { ok: true; value: string }
  | { ok: false; kind: 'conflict'; current: unknown; currentHash: string }
  | { ok: false; kind: 'invalid'; error: string } {
  if (typeof currentValue !== 'string') {
    return { ok: false, kind: 'invalid', error: 'splice requiere un texto actual (string)' };
  }
  if (typeof op.prevHash !== 'string' || !op.prevHash) {
    return { ok: false, kind: 'invalid', error: 'splice requiere prevHash' };
  }
  const curHash = hashValue(currentValue);
  if (curHash !== op.prevHash) {
    return { ok: false, kind: 'conflict', current: currentValue, currentHash: curHash };
  }
  const start = Number(op.start);
  const deleteCount = Number(op.deleteCount ?? 0);
  const insert = op.insert === undefined ? '' : op.insert;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(deleteCount) ||
    start < 0 ||
    deleteCount < 0 ||
    start + deleteCount > currentValue.length
  ) {
    return { ok: false, kind: 'invalid', error: 'splice: rango fuera de límites' };
  }
  if (typeof insert !== 'string') {
    return { ok: false, kind: 'invalid', error: 'splice: insert debe ser string' };
  }
  const next = currentValue.slice(0, start) + insert + currentValue.slice(start + deleteCount);
  if (typeof op.afterHash === 'string' && op.afterHash && hashValue(next) !== op.afterHash) {
    return { ok: false, kind: 'invalid', error: 'splice: afterHash no coincide con el resultado' };
  }
  return { ok: true, value: next };
}

// -------------------------------------------------------------------------------------------------------------------
// 5. `legacySet` op (§2.10, §4.3, P6.1)
// -------------------------------------------------------------------------------------------------------------------

export function applyLegacySetOp(
  working: AnyObj,
  container: string,
  incomingVal: unknown,
  opts: {
    srcRev?: number;
    stamp?: unknown;
    intent?: GroupIntent;
    ctx?: LegacySetContext;
  }
):
  | { ok: true; doc: AnyObj; droppedEchoPaths: Path[] }
  | { ok: false; kind: 'invalid'; error: string }
  | { ok: false; kind: 'rejected'; reason: 'prev' } {
  if (!LEGACY_SET_CONTAINERS.has(container)) {
    return { ok: false, kind: 'invalid', error: `legacySet no soporta el contenedor «${container}»` };
  }
  const ctx = opts.ctx;
  // Skeptic P6.1 #1: legacySet MUST carry a verifiable source revision; never silently overwrite recent changes.
  if (typeof opts.srcRev !== 'number' || !Number.isSafeInteger(opts.srcRev) || opts.srcRev < 0) {
    return { ok: false, kind: 'invalid', error: 'legacySet requiere srcRev válido (entero >= 0)' };
  }
  if (!ctx?.index || !ctx.index.isIndexed(ctx.docId) || opts.srcRev > ctx.currentRev) {
    return { ok: false, kind: 'rejected', reason: 'prev' };
  }
  let filteredVal = incomingVal;
  const droppedEchoPaths: Path[] = [];

  {
    const candidate: AnyObj = { ...working, [container]: incomingVal };
    const echoIndex: EchoIndex = ctx.index;
    const echo = checkStaleEcho({
      docId: ctx.docId,
      current: working,
      incoming: candidate,
      currentRev: ctx.currentRev,
      firstBootSeq: ctx.firstBootSeq ?? 0,
      sender: 'tab',
      rev: opts.srcRev,
      hasPutInfo: true,
      patchKeys: [container],
      stamp: opts.stamp,
      index: echoIndex,
      valueAt: ctx.docAtRev
        ? (p, rev) => {
            const snap = ctx.docAtRev!(ctx.docId, rev, { paths: [p] });
            if (!snap || snap.beyondHorizon || !snap.doc) return undefined;
            return getLeafValue(snap.doc, p);
          }
        : undefined,
    });
    const toDrop = echo.decisions.filter(
      (d) => d.path[0] === container && (DROP_REASONS.has(d.reason) || d.reason === 'own-superseded')
    );
    if (toDrop.length) {
      for (const d of toDrop) droppedEchoPaths.push(d.path);
      const kept = keepCurrentAt(
        working,
        candidate,
        toDrop.map((d) => d.path)
      );
      filteredVal = kept.doc[container];
    }
  }

  const allowExplicitClear = (opts.intent?.clear || []).includes(container);
  const engine = isValidFlowEngine(working.flowVideoEngine) ? working.flowVideoEngine : undefined;
  let mergedVal: unknown = filteredVal;

  if (container === 'clips') {
    if (ctx?.mergers?.mergeClips) {
      mergedVal = ctx.mergers.mergeClips(filteredVal, working, { allowExplicitClear, engine });
    }
  } else if (container === 'docGraphicsAuto') {
    mergedVal = mergeDocGraphicsAuto(filteredVal as any, working.docGraphicsAuto as any);
  } else if (container === 'docGraphics') {
    const deletedIds = (working.docGraphicsAuto as any)?.deletedIds;
    mergedVal = mergeDocGraphicsLists(filteredVal, working.docGraphics, deletedIds);
  } else if (container === 'clipFaces') {
    mergedVal = mergeClipFaces(filteredVal as any, working.clipFaces as any);
  } else if (container === 'docGraphicsDesign') {
    mergedVal = mergeDocGraphicsDesign(filteredVal as any, working.docGraphicsDesign as any);
  } else if (container === 'timelineSettings') {
    if (isPlainObject(working.timelineSettings) && isPlainObject(filteredVal)) {
      mergedVal = { ...(working.timelineSettings as AnyObj), ...(filteredVal as AnyObj) };
    }
  }

  const nextDoc: AnyObj = { ...working };
  if (mergedVal === undefined) {
    delete nextDoc[container];
  } else {
    nextDoc[container] = mergedVal;
  }
  return { ok: true, doc: nextDoc, droppedEchoPaths };
}

// -------------------------------------------------------------------------------------------------------------------
// 6. Cross-doc ownership validation (§2.6 step 4, P6.1)
// -------------------------------------------------------------------------------------------------------------------

function ttsBaseName(url: unknown): string {
  const m = String(url || '').match(/tts-files\/([^/?#]+\.(?:mp3|wav))/i);
  if (!m) return '';
  try {
    return decodeURIComponent(m[1]).toLowerCase();
  } catch {
    return m[1].toLowerCase();
  }
}

export function validateCrossDocOwnership(
  docId: string,
  current: AnyObj,
  working: AnyObj,
  ops: ReadonlyArray<LeafOp>,
  allDocs: ReadonlyArray<AnyObj> | undefined
): GroupReason[] {
  if (!Array.isArray(allDocs) || allDocs.length < 2) return [];
  const reasons = new Set<GroupReason>();
  const touched = new Set<string>(ops.map((o) => (typeof o.p[0] === 'string' ? o.p[0] : '')));
  const others = allDocs.filter((d) => d && typeof d.id === 'string' && d.id !== docId);
  if (!others.length) return [];

  // foreign-clip: any added/changed clip id or non-positional saved file owned exclusively by another doc
  if (touched.has(CLIPS_FIELD) && Array.isArray(working.clips)) {
    const idOwner = new Map<string, string>();
    const fileOwner = new Map<string, string>();
    const claim = (m: Map<string, string>, k: string, owner: string) => {
      if (!k) return;
      const prev = m.get(k);
      m.set(k, prev && prev !== owner ? '*' : owner);
    };
    for (const d of others) {
      for (const c of Array.isArray(d.clips) ? d.clips : []) {
        claim(idOwner, String(c?.id || '').trim(), d.id);
        claim(fileOwner, String(c?.videoSavedFileName || '').trim(), d.id);
      }
    }
    const ownIds = new Set(
      (Array.isArray(current.clips) ? current.clips : []).map((c: any) => String(c?.id || '').trim()).filter(Boolean)
    );
    const ownFiles = new Set(
      (Array.isArray(current.clips) ? current.clips : [])
        .map((c: any) => String(c?.videoSavedFileName || '').trim())
        .filter(Boolean)
    );
    for (const c of working.clips as AnyObj[]) {
      const cid = String(c?.id || '').trim();
      const cfile = String(c?.videoSavedFileName || '').trim();
      const idOwn = cid ? idOwner.get(cid) : undefined;
      if (cid && idOwn && idOwn !== '*' && !ownIds.has(cid)) {
        reasons.add('foreign-clip');
        break;
      }
      const fOwn = cfile ? fileOwner.get(cfile) : undefined;
      if (cfile && fOwn && fOwn !== '*' && !ownFiles.has(cfile) && !isPositionalBrollFileName(cfile)) {
        reasons.add('foreign-clip');
        break;
      }
    }
  }

  // foreign-voice: masterAudioUrl pointing to a tts-files/<name> owned by another doc
  if (touched.has('masterAudioUrl')) {
    const nextBase = ttsBaseName(working.masterAudioUrl);
    const curBase = ttsBaseName(current.masterAudioUrl);
    if (nextBase && nextBase !== curBase) {
      const owners = new Set<string>();
      for (const d of others) {
        if (ttsBaseName(d.masterAudioUrl) === nextBase) owners.add(d.id);
      }
      if (owners.size === 1) reasons.add('foreign-voice');
    }
  }

  // duplicate-design: docGraphicsDesign signature already used by another doc
  if (touched.has('docGraphicsDesign')) {
    const nextDesign = docGraphicsDesignOf(working as any);
    const curDesign = docGraphicsDesignOf(current as any);
    if (nextDesign) {
      const nextSig = docGraphicsDesignSignature(normalizeDocGraphicsDesign(nextDesign));
      const curSig = curDesign ? docGraphicsDesignSignature(normalizeDocGraphicsDesign(curDesign)) : '';
      if (nextSig !== curSig) {
        const usedByOther = others.some((d) => {
          const od = docGraphicsDesignOf(d as any);
          return od ? docGraphicsDesignSignature(normalizeDocGraphicsDesign(od)) === nextSig : false;
        });
        if (usedByOther) reasons.add('duplicate-design');
      }
    }
  }

  // foreign-folder: downloadFolderName already assigned to another doc
  if (touched.has('downloadFolderName')) {
    const nextFolder = String(working.downloadFolderName || '').trim().toLowerCase();
    const curFolder = String(current.downloadFolderName || '').trim().toLowerCase();
    if (nextFolder && nextFolder !== curFolder) {
      if (others.some((d) => String(d.downloadFolderName || '').trim().toLowerCase() === nextFolder)) {
        reasons.add('foreign-folder');
      }
    }
  }

  return [...reasons];
}

// -------------------------------------------------------------------------------------------------------------------
// 7. AutoVsUserGuard: `auto-over-user` (direct + membership) & `auto-loop` (1 h block)
// -------------------------------------------------------------------------------------------------------------------

export function sameLineagePrefix(entryLin: string | undefined, clientId: string): boolean {
  if (!entryLin || !clientId) return false;
  if (entryLin === clientId) return true;
  if (entryLin.startsWith(`${clientId}.`) || clientId.startsWith(`${entryLin}.`)) return true;
  const eTab = entryLin.split('.')[0];
  const cTab = clientId.split('.')[0];
  return Boolean(eTab && cTab && eTab === cTab);
}

// Server-side allowlist of legitimate source paths for automatic derivations.
// Prevents an auto:* writer from claiming an unrelated changed field (e.g. thumbnailTextOverlay) to bypass
// a manual correction (e.g. publishTitle). Targets absent from this map cannot be bypassed by `sources`.
const ALLOWED_AUTO_SOURCES: Readonly<Record<string, ReadonlySet<string>>> = {
  references: new Set(['rawReferencePrompts']),
  sunoTracks: new Set(['rawSunoText']),
  clips: new Set(['rawClipsText', 'timelineFormattedText']),
  docGraphics: new Set(['voiceoverScript', 'timelineFormattedText', 'correctedSrt']),
  timelineSentences: new Set(['voiceoverScript']),
  timelineFormattedText: new Set(['voiceoverScript']),
};

function isUserSource(src: string | undefined): boolean {
  return src === 'user' || (typeof src === 'string' && src.startsWith('user+'));
}

function sourceChangedAfter(
  index: LeafIndex,
  docId: string,
  targetPath: Path,
  sources: ReadonlyArray<Path> | undefined,
  afterRev: number
): boolean {
  if (!Array.isArray(sources) || !sources.length) return false;
  const targetTop = typeof targetPath[0] === 'string' ? targetPath[0] : '';
  const allowed = targetTop ? ALLOWED_AUTO_SOURCES[targetTop] : undefined;
  if (!allowed) return false;
  const targetKey = pathKey(targetPath);
  for (const sp of sources) {
    if (!Array.isArray(sp) || !sp.length) continue;
    if (pathKey(sp) === targetKey) continue;
    const srcTop = typeof sp[0] === 'string' ? sp[0] : '';
    if (!srcTop || !allowed.has(srcTop)) continue;
    const entries = index.entries(docId, sp);
    if (entries.some((e) => e.rev > afterRev)) return true;
  }
  return false;
}

function isBlockingUserEntry(
  entry: LeafIndexEntry | undefined,
  nowMs: number,
  index: LeafIndex,
  docId: string,
  targetPath: Path,
  sources: ReadonlyArray<Path> | undefined
): boolean {
  if (!entry || !isUserSource(entry.src)) return false;
  if (nowMs - entry.at >= AUTO_OVER_USER_WINDOW_MS) return false;
  if (sourceChangedAfter(index, docId, targetPath, sources, entry.rev)) return false;
  return true;
}

const LOOP_WINDOW_MS = 10 * 60 * 1000;
const LOOP_MAX_ENTRIES = 20;

interface LoopPreviewEntry {
  hash: string;
  lin: string;
  at: number;
}

export class AutoVsUserGuard {
  private readonly tracker = new AutoLoopTracker();
  private readonly history = new Map<string, LoopPreviewEntry[]>();
  private readonly blockedUntil = new Map<string, number>();

  /** Read-only check: NEVER mutates loop counters or blocklist (safe for dryRun and rejected/failed commits). */
  check(params: {
    docId: string;
    src: string;
    clientId: string;
    sources?: ReadonlyArray<Path>;
    ops: ReadonlyArray<LeafOp>;
    index?: LeafIndex;
    nowMs: number;
  }): { reasons: Array<'auto-over-user' | 'auto-loop'>; paths: Path[]; trippedPaths: Path[] } {
    const { docId, src, clientId, sources, ops, index, nowMs } = params;
    if (!src.startsWith('auto:')) return { reasons: [], paths: [], trippedPaths: [] };

    const reasons = new Set<'auto-over-user' | 'auto-loop'>();
    const flagged: Path[] = [];
    const trippedPaths: Path[] = [];
    const checkedKeyed = new Set<string>();

    for (const op of ops) {
      const k = `${docId}\0${pathKey(op.p)}`;
      const blockedExp = this.blockedUntil.get(k);
      if (blockedExp !== undefined && nowMs < blockedExp) {
        reasons.add('auto-loop');
        flagged.push(op.p);
        continue;
      }

      let opBlockedByUser = false;
      if (index) {
        // Direct path auto-over-user (protects user edit regardless of tab/client prefix)
        const entries = index.entries(docId, op.p);
        const last = entries.length ? entries[entries.length - 1] : undefined;
        if (isBlockingUserEntry(last, nowMs, index, docId, op.p, sources)) {
          reasons.add('auto-over-user');
          flagged.push(op.p);
          opBlockedByUser = true;
        }

        // Descendant protection: removing or replacing a container/element must never wipe recent user edits to its fields
        const topField = typeof op.p[0] === 'string' ? op.p[0] : '';
        const mayWipeDescendants =
          (op.k === 'remove' || op.k === 'set') &&
          (op.p.length === 1 || (op.p.length === 2 && KEYED_FIELDS.has(topField)));
        if (!opBlockedByUser && mayWipeDescendants) {
          const desc = index.descendantEntries(docId, op.p);
          const lastUserDesc = [...desc].reverse().find((e) => isUserSource(e.src));
          if (isBlockingUserEntry(lastUserDesc, nowMs, index, docId, op.p, sources)) {
            reasons.add('auto-over-user');
            flagged.push(op.p);
            opBlockedByUser = true;
          }
        }

        // Membership form for keyed collections (re-created items with fresh ids)
        const isMembershipOp = op.k === 'insert' || op.k === 'remove' || op.p.length === 1;
        if (topField && KEYED_FIELDS.has(topField) && !checkedKeyed.has(topField) && isMembershipOp) {
          checkedKeyed.add(topField);
          const mEntries = index.membershipEntries(docId, topField);
          const lastM = mEntries.length ? mEntries[mEntries.length - 1] : undefined;
          if (isBlockingUserEntry(lastM, nowMs, index, docId, [topField], sources)) {
            reasons.add('auto-over-user');
            flagged.push([topField]);
            opBlockedByUser = true;
          }
        }
      }

      if (opBlockedByUser) continue;

      if (this.wouldTripLoop(k, hashValue(op.nv), clientId, nowMs)) {
        reasons.add('auto-loop');
        flagged.push(op.p);
        trippedPaths.push(op.p);
      }
    }

    return { reasons: [...reasons], paths: flagged, trippedPaths };
  }

  /** Called ONLY after a real commit succeeded (`applied`), never on dryRun or failed writes. */
  recordCommitted(params: {
    docId: string;
    src: string;
    clientId: string;
    ops: ReadonlyArray<LeafOp>;
    nowMs: number;
  }): void {
    const { docId, src, clientId, ops, nowMs } = params;
    if (!src.startsWith('auto:')) return;
    const cutoff = nowMs - LOOP_WINDOW_MS;
    for (const op of ops) {
      const k = `${docId}\0${pathKey(op.p)}`;
      const h = hashValue(op.nv);
      const list = this.prunedHistory(k, cutoff);
      const last = list.length ? list[list.length - 1] : null;
      if (!last || last.hash !== h) {
        list.push({ hash: h, lin: clientId, at: nowMs });
        if (list.length > LOOP_MAX_ENTRIES) list.splice(0, list.length - LOOP_MAX_ENTRIES);
      }
      this.history.set(k, list);
      if (this.tracker.record(docId, op.p, h, clientId, nowMs)) {
        this.setBlock(k, nowMs + AUTO_LOOP_BLOCK_MS);
      }
    }
  }

  /** Sets the 1-hour loop block on real (non-dryRun) tripped writes rejected by enforce mode. */
  blockTripped(docId: string, trippedPaths: ReadonlyArray<Path>, nowMs: number): void {
    for (const p of trippedPaths) {
      this.setBlock(`${docId}\0${pathKey(p)}`, nowMs + AUTO_LOOP_BLOCK_MS);
    }
  }

  private prunedHistory(key: string, cutoff: number): LoopPreviewEntry[] {
    const list = this.history.get(key);
    if (!list) return [];
    let keepFrom = 0;
    while (keepFrom < list.length && list[keepFrom].at < cutoff) keepFrom++;
    return keepFrom > 0 ? list.slice(keepFrom) : list.slice();
  }

  private wouldTripLoop(key: string, valueHash: string, lin: string, nowMs: number): boolean {
    const list = this.prunedHistory(key, nowMs - LOOP_WINDOW_MS);
    const last = list.length ? list[list.length - 1] : null;
    if (!last || last.hash !== valueHash) {
      list.push({ hash: valueHash, lin, at: nowMs });
      if (list.length > LOOP_MAX_ENTRIES) list.splice(0, list.length - LOOP_MAX_ENTRIES);
    }
    if (list.length - 1 <= 4) return false;
    const lineages = new Set<string>();
    for (const e of list) {
      lineages.add(e.lin);
      if (lineages.size >= 2) return true;
    }
    return false;
  }

  private setBlock(key: string, untilMs: number) {
    if (this.blockedUntil.size >= MAX_LOOP_BLOCKS) {
      const oldest = this.blockedUntil.keys().next().value;
      if (oldest !== undefined) this.blockedUntil.delete(oldest);
    }
    this.blockedUntil.set(key, untilMs);
  }
}

// -------------------------------------------------------------------------------------------------------------------
// 8. `stored` diff & `catchUp` journal slice (§2.5)
// -------------------------------------------------------------------------------------------------------------------

export function buildStoredDiffs(
  sent: ReadonlyArray<{ path: Path; value: unknown }>,
  storedDoc: AnyObj | undefined
): Array<{ path: Path; value: unknown }> {
  if (!storedDoc || !sent.length) return [];
  const out: Array<{ path: Path; value: unknown }> = [];
  const seen = new Set<string>();
  for (const item of sent) {
    const pk = pathKey(item.path);
    if (seen.has(pk)) continue;
    seen.add(pk);
    const actual = getLeafValue(storedDoc, item.path);
    if (!sameValue(actual, item.value)) {
      out.push({ path: item.path, value: actual });
    }
  }
  return out;
}

export interface CatchUpEntry {
  rev: number;
  origin: string;
  ops: JournalLine['ops'];
}

export function buildCatchUp(
  historyScan: (id: string, opts: { limit?: number; maxScan?: number }) => { lines: JournalLine[]; truncated: boolean },
  docId: string,
  baseRev: number,
  maxBytes: number = CATCH_UP_MAX_BYTES
): { catchUp?: CatchUpEntry[]; refetch?: true } {
  const { lines, truncated } = historyScan(docId, { limit: 500, maxScan: 5000 });
  const newer = lines.filter((l) => l.rev > baseRev).sort((a, b) => a.rev - b.rev);
  if (truncated && newer.length > 0 && newer[0].rev > baseRev + 1) {
    return { refetch: true };
  }
  const catchUp: CatchUpEntry[] = [];
  let totalBytes = 2; // "[]"
  for (const l of newer) {
    const who = l.origin?.src || l.origin?.actor || '';
    const origin = !who
      ? l.origin?.kind || 'server'
      : who.startsWith(`${l.origin?.kind}:`)
        ? who
        : `${l.origin?.kind || 'server'}:${who}`;
    const entry: CatchUpEntry = { rev: l.rev, origin, ops: l.ops };
    const size = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
    totalBytes += size;
    if (totalBytes > maxBytes) return { refetch: true };
    catchUp.push(entry);
  }
  return { catchUp };
}
