/**
 * P3 (design/p3-design.md §1): the checked-mode validators shared by the transaction route, the CLI's dry runs and,
 * later, P4's ingestion. Pure: they read the current doc and the ops a group would apply, never change them.
 *
 * - Clip selectors (§2.7): `clips#n` resolves among the clips with that number; an id that differs is
 *   `clip-replaced` (the slot was regenerated), several clips with the number need `@occ` (`ambiguous-selector`),
 *   none is `clip-missing`.
 * - `locked` (§2.6 step 4): while `PRODUCTION_LOCKED === 'YES'`, an op that CHANGES a frozen doc field, a frozen clip
 *   field or the clip list's structure is refused; unlocking needs `intent.unlock`.
 * - `needs-intent`: emptying a protected text longer than 80 characters, lowering `rawClipsText` below half of its
 *   authored blocks, or blanking an authored clip prompt, unless `intent.clear` names the field.
 * - Server-owned paths (§2.2) are not refused: the caller drops them with a warning.
 */
import { canonicalJson } from './canonical';
import { clipSlots, isPlainObject, type LeafOp } from './leaves';
import { parseRawClipsText } from './rawLines';
import {
  CLIPS_FIELD,
  isClipSelector,
  isServerOwnedPromptKey,
  RAW_CLIPS_FIELD,
  SERVER_OWNED_TOP,
  type ClipSelector,
  type Path,
} from './paths';

/** Doc fields frozen while a documentary is locked (moved from server.ts; the same list protectLockedDocs uses). */
export const LOCKED_DOC_FROZEN_FIELDS = [
  'voiceoverScript',
  'timelineSentences',
  'timelineFormattedText',
  'correctedSrt',
  'audioTracks',
  'masterAudioUrl',
  'confirmedFinalDuration',
  'rawClipsText',
  'operationalHeader',
] as const;

/** Clip fields frozen while a documentary is locked (moved from server.ts). */
export const LOCKED_CLIP_FROZEN_FIELDS = [
  'id',
  'clipNumber',
  'timeRange',
  'narrationSegment',
  'pauseNotes',
  'imagePrompt',
  'videoPrompt',
  'previousVideoPrompt',
  'cameraSelection',
  'visualExplanation',
  'isStaticBroll',
  'brollCameraMotion',
  'vfxEngine',
  'portalType',
  'motionEnergy',
  'endImagePrompt',
  'vfxNote',
  'auditStatus',
  'auditReason',
] as const;

/** Texts that are not emptied without saying so (the same list as App.tsx PROTECTED_DOC_TEXT_FIELDS). */
export const PROTECTED_DOC_TEXT_FIELDS = [
  'rawClipsText',
  'voiceoverScript',
  'deepResearchPrompt',
  'deepResearchResult',
  'sectionsStructure',
  'correctedSrt',
  'rawReferencePrompts',
  'rawSunoText',
  'thumbnailPrompt',
  'rawYoutubeMetadata',
  'rawFacebookMetadata',
] as const;

const PROTECTED_MIN_CHARS = 80;
const FROZEN_DOC = new Set<string>(LOCKED_DOC_FROZEN_FIELDS);
const FROZEN_CLIP = new Set<string>(LOCKED_CLIP_FROZEN_FIELDS);
const PROTECTED = new Set<string>(PROTECTED_DOC_TEXT_FIELDS);

export type GroupReason =
  | 'locked'
  | 'needs-intent'
  | 'clip-missing'
  | 'clip-replaced'
  | 'ambiguous-selector'
  | 'mirror-mismatch'
  | 'auto-over-user'
  | 'auto-loop'
  | 'foreign-clip'
  | 'foreign-voice'
  | 'duplicate-design'
  | 'foreign-folder';

export interface GroupIntent {
  /** fields the group may empty (needs-intent) */
  clear?: string[];
  /** a group that turns PRODUCTION_LOCKED off */
  unlock?: boolean;
  /** P6.1: marks an explicit Stage 1 clear (stamps STAGE1_CLEARED_AT) */
  stage1Clear?: boolean;
}

type AnyObj = Record<string, unknown>;

export function isLocked(doc: AnyObj | null | undefined): boolean {
  const pc = doc && isPlainObject(doc.promptConfig) ? (doc.promptConfig as AnyObj) : null;
  return !!pc && pc.PRODUCTION_LOCKED === 'YES';
}

/**
 * A clip selector of a path, resolved against the current clips. Returns the path with the slot's own selector
 * (`{n}` or `{n, occ}`, the id the clip has) or the reason it does not resolve. Paths that are not under a clip
 * come back unchanged. `allowMissing`: an insert of a new clip.
 */
export function resolveClipPath(
  doc: AnyObj,
  p: Path,
  allowMissing = false
): { ok: true; path: Path } | { ok: false; reason: 'clip-missing' | 'clip-replaced' | 'ambiguous-selector' } {
  if (p[0] !== CLIPS_FIELD || p.length < 2 || !isClipSelector(p[1])) return { ok: true, path: p };
  const sel = p[1] as ClipSelector;
  const slots = clipSlots(doc[CLIPS_FIELD]) || [];
  const same = slots.filter((s) => (s.seg as ClipSelector).n === sel.n);
  if (!same.length) return allowMissing ? { ok: true, path: p } : { ok: false, reason: 'clip-missing' };
  let slot = same[0];
  if (same.length > 1) {
    if (sel.occ === undefined) return { ok: false, reason: 'ambiguous-selector' };
    const hit = same.find((s) => ((s.seg as ClipSelector).occ ?? 0) === sel.occ);
    if (!hit) return { ok: false, reason: 'clip-missing' };
    slot = hit;
  } else if (sel.occ) {
    return { ok: false, reason: 'clip-missing' };
  }
  const id = typeof slot.value.id === 'string' ? slot.value.id : undefined;
  if (sel.id && id && sel.id !== id) return { ok: false, reason: 'clip-replaced' };
  const seg: ClipSelector = { ...(slot.seg as ClipSelector), ...(id ? { id } : {}) };
  return { ok: true, path: [p[0], seg, ...p.slice(2)] };
}

/** A server-owned path (§2.2): `rev`, `id`, `createdAt`, `updatedAt` and the REMOTE_* status/ACK keys. */
export function isServerOwnedOpPath(p: Path): boolean {
  if (p.length === 1 && typeof p[0] === 'string' && SERVER_OWNED_TOP.has(p[0])) return true;
  return p[0] === 'promptConfig' && typeof p[1] === 'string' && isServerOwnedPromptKey(p[1]);
}

function textLen(v: unknown): number {
  return typeof v === 'string' ? v.trim().length : 0;
}

function authoredBlocks(text: unknown): number {
  const entries = parseRawClipsText(text);
  if (!entries) return 0;
  return entries.filter((e) => /^(Image|Clip) \d+$/.test(e.key)).length;
}

function isEmptyish(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && !v.trim());
}

/**
 * The reasons a group is refused, from the ops it would apply to `current` (leaf ops with their previous values, as
 * diffLeaves makes them). An empty list: the group may go on.
 */
export function validateGroup(current: AnyObj, ops: ReadonlyArray<LeafOp>, intent: GroupIntent = {}): GroupReason[] {
  const reasons = new Set<GroupReason>();
  const clear = new Set((intent.clear || []).map(String));
  const locked = isLocked(current);
  for (const op of ops) {
    const p = op.p;
    const field = typeof p[0] === 'string' ? p[0] : '';
    // locked
    if (locked) {
      if (field === 'promptConfig' && p[1] === 'PRODUCTION_LOCKED' && op.nv !== 'YES' && !intent.unlock) reasons.add('locked');
      if (p.length === 1 && FROZEN_DOC.has(field)) reasons.add('locked');
      if (field === RAW_CLIPS_FIELD) reasons.add('locked');
      if (field === CLIPS_FIELD) {
        if (op.k === 'insert' || op.k === 'remove' || op.k === 'order') reasons.add('locked');
        else if (p.length >= 3 && typeof p[2] === 'string' && FROZEN_CLIP.has(p[2])) reasons.add('locked');
      }
    }
    // needs-intent: emptying a protected text
    if (p.length === 1 && PROTECTED.has(field) && !clear.has(field)) {
      if (textLen(op.pv) > PROTECTED_MIN_CHARS && isEmptyish(op.nv)) reasons.add('needs-intent');
    }
    // needs-intent: rawClipsText losing more than half of its authored blocks (a line op keeps the others)
    if (field === RAW_CLIPS_FIELD && p.length === 1 && !clear.has(RAW_CLIPS_FIELD)) {
      const before = authoredBlocks(op.pv);
      if (before > 0 && authoredBlocks(op.nv) < before / 2) reasons.add('needs-intent');
    }
    // needs-intent: blanking an authored clip prompt
    if (field === CLIPS_FIELD && p.length >= 3 && (p[2] === 'imagePrompt' || p[2] === 'videoPrompt')) {
      if (!clear.has(String(p[2])) && !clear.has(CLIPS_FIELD) && textLen(op.pv) > 20 && isEmptyish(op.nv)) reasons.add('needs-intent');
    }
    if (field === CLIPS_FIELD && op.k === 'remove' && !clear.has(CLIPS_FIELD)) {
      const v = op.pv as AnyObj | undefined;
      if (v && (textLen(v.imagePrompt) > 20 || textLen(v.videoPrompt) > 20)) reasons.add('needs-intent');
    }
  }
  // rawClipsText as line ops (diffLeaves keys the text by label): the authored blocks left after the group
  if (!clear.has(RAW_CLIPS_FIELD)) {
    const before = authoredBlocks(current[RAW_CLIPS_FIELD]);
    if (before > 0) {
      let after = before;
      for (const op of ops) {
        if (op.p[0] !== RAW_CLIPS_FIELD || op.p.length !== 2 || op.k !== 'line') continue;
        const seg = op.p[1] as { line?: unknown };
        if (typeof seg?.line !== 'string' || !/^(Image|Clip) \d+$/.test(seg.line)) continue;
        if (op.nv === undefined && op.pv !== undefined) after--;
        else if (op.pv === undefined && op.nv !== undefined) after++;
      }
      if (after < before / 2) reasons.add('needs-intent');
    }
  }
  return [...reasons];
}

/** Two values equal for the no-op and prev rules (canonical JSON; absent only equals absent). */
export function sameValue(a: unknown, b: unknown): boolean {
  if ((a === undefined) !== (b === undefined)) return false;
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}
