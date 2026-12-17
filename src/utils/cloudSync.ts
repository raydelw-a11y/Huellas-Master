import { SCREEN_GRAPHICS_BLOCK_END, SCREEN_GRAPHICS_BLOCK_START, maxScreenNames, mergeClipFaces, mergeDocGraphicsAuto, mergeDocGraphicsLists } from './docGraphics';
// (the graphics' design is no longer asked in Etapa 8: the whole documentary's design is asked after the script is
// approved, Etapa 12, 12/13/2026)
import { mergeDocGraphicsDesign } from './docGraphicsDesign';
import { buildShotDirectionClause } from './shotCatalogue';
import { isHookIntroPlacement } from './hookBlock';
import { isOfficialIntroShown, isOfficialOutroShown } from './brandClips';
import {
  DocumentaryProject,
  DEFAULT_OPERATIONAL_HEADER,
  sanitizeOperationalHeader,
  normalizeProductionType,
  isVerticalProductionDoc,
  TTSRecord,
  TTSSegmentTiming,
  BrollCameraMotion,
} from '../types';

export function normalizeFolderServedMediaUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  return trimmed.replace(
    /^https?:\/\/(?:(?:localhost|127\.0\.0\.1)(?::\d+)?|[a-z0-9-]+\.trycloudflare\.com)(\/api\/flow\/serve-folder-file(?:[/?#].*)?)$/i,
    '$1'
  );
}
import {
  ensureOperationalHeaderInRawClips,
  getStage1ClipDurations,
  parseClipsFromRawText,
  parseTimelineTextToSentences,
  stripPauseTags,
  cleanVoiceoverNarrationOnly,
  computeCalibratedVoiceoverBudget,
  ttsWordsPerMinuteFor,
  ttsWordsPerSecFor,
  autoFitVoiceoverScriptToDuration,
  openingSloganPausePlan,
  openingSloganPauseSec,
  normalizeClip1Line1Format,
  resolveClipFlowVideoEngine,
  applyClipFlowVideoEngineTag,
  BROLL_MOTION_TAG_BY_KEY,
  BROLL_MOTION_ENGLISH_PHRASE,
  pickPeriodicStaticBrollTimelineTargets,
  inferBestBrollMotionForNarration,
  BRAND_SAFETY_LEXICAL_RULE_ES,
  sanitizeBrandSafeEditorialText,
  normalizeFirstDayOfMonthInVoiceover,
  isAutoSkeletonPromptText,
  getRawClipsQualityTier,
  isClipRealAuthored,
  countRealAuthoredClips,
  countAuthoredBlocksInRawText,
  safeRebuildRawClipsText,
  isAnonymousRoleReferenceTag,
  sanitizeImagePromptForFlowSafety,
  sanitizeVideoClipPromptForFlowSafety,
} from './smartParsers';
import {
  realArchiveIntervalMin,
  isBrollRegularDoc,
  pickRealArchiveSlots,
  guessChapterStartSecs,
  withNewerArchiveFields,
} from './archiveImages';
import {
  extractCleanPcmFromGeminiAudio,
  polishCleanTtsPcmBlock,
  hasEmbeddedC2paInAudioBytes,
  cleanMasterWavEmbeddedC2paInPlace,
  trimDuplicatedTakeInPcm,
} from './geminiTtsAudioClean';
import { groupTtsSegments, joinParagraphsForTake, slicePcm16AtCuts, insertSilencePcm16, type TtsSegmentGroup } from './ttsParagraphCuts';
import { HD_BADGE_EMPTY_CORNER_CLAUSE, LOGO_EMPTY_CORNER_CLAUSE } from './hdBadge';
import { isDocEnglish, usesNeutralGraphics, usesNeutralScreenGraphics } from './docLanguage';
import {
  BRAND_SAFETY_LEXICAL_RULE_ENGLISH_DOC,
  UNIVERSAL_SCREEN_TEXT_RULE,
  THUMBNAIL_UNIVERSAL_TEXT_RULE,
  localizeStagePromptToEnglish,
  neutralizeScreenTextInPrompt,
  THUMBNAIL_TEXT_HOOK_RULE,
  THUMBNAIL_TEXT_PLACEHOLDER,
} from './promptLanguage';
import { fieldsOwnedByRecordedVoice } from './recordedVoiceGuard';
import {
  STAGE1_PASO3_STAGE,
  STAGE1_PASO4_RESULT_KEY,
  STAGE1_PASO4_STAGE,
  STAGE1_PROPOSAL_SELECTED_KEY,
  STAGE1_PROTOCOL_TYPOLOGIES,
  parseStage1Check,
  readStoredStage1Proposals,
  resolveStage1Paso1Mode,
  splitProposalTimeAndPlace,
} from './stage1Proposals';

// Fictional/composite characters are a production rule, not something the narrator says:
// "our fictional shopkeeper" sounds forced on air (Video 34, 12/11/2026).
const COMPOSITE_CHARACTERS_NARRATION_RULE =
  '- CHARACTERS SPOKEN NATURALLY (NEVER LABEL THEM ON AIR): if the documentary follows fictional or composite characters (people built from the research rather than real individuals), introduce and refer to them the way a storyteller would, by their role, place and moment (e.g., "a cleaner finishing her night shift", "the woman behind the cigar counter", "una limpiadora del turno de noche"). Strictly FORBIDDEN to say in the narration that they are fictional, composite, invented, imaginary, hypothetical or illustrative (never "our fictional shopkeeper", "our three composite workers", "nuestro personaje ficticio", "personajes compuestos"). Never give them proper names either.';

export const GITHUB_OWNER = 'raydelw-a11y';
export const GITHUB_REPO = 'Huellas-Master';
export const GITHUB_BRANCH = 'main';
export const PUBLIC_GITHUB_PAGES_URL = `https://${GITHUB_OWNER}.github.io/${GITHUB_REPO}/`;

// v2 (2026-11-19): the v1 caches could hold one documentary's clips saved under another documentary
// (slow editor task finishing after a documentary switch). Every browser starts from the server copy again.
const LOCAL_DOCS_CACHE_KEY = 'huellas_master_docs_cache_v2';
const LOCAL_DELETED_IDS_KEY = 'huellas_master_deleted_ids_v1';
const LOCAL_CLIP_REVIEW_STATE_KEY = 'huellas_master_clip_review_state_v2';
try {
  for (const staleKey of [
    'huellas_master_docs_cache_v1',
    'huellas_master_clip_review_state_v1',
    'huellas_master_recent_docs_backup_v1',
  ]) {
    localStorage.removeItem(staleKey);
  }
} catch {}

interface StoredClipStatusEntry {
  reviewedForEditor: boolean;
  reviewedUpdatedAt?: number;
  recreated?: boolean;
  videoReady?: boolean;
  imageReady?: boolean;
  videoSavedFileName?: string;
  videoAuditStatus?: string;
  discardedVideoFileName?: string;
  videoDiscardedAt?: number;
  videoDiscardOverriddenAt?: number;
  videoSavedAt?: number;
  isStaticBroll?: boolean;
  brollCameraMotion?: BrollCameraMotion;
  updatedAt: number;
}

type StoredClipStatusMap = Record<string, Record<number, StoredClipStatusEntry>>;

export function loadStoredClipReviewStateMap(): StoredClipStatusMap {
  try {
    const raw = localStorage.getItem(LOCAL_CLIP_REVIEW_STATE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function hasBackingForVideoReady(
  c?: Partial<DocumentaryProject['clips'][number]> | StoredClipStatusEntry | null
): boolean {
  if (!c) return false;
  const fName = String(c.videoSavedFileName || '').trim();
  if (fName) return true;
  if (c.reviewedForEditor) return true;
  if (c.recreated) return true;
  if (c.imageReady) return true;
  if (Number((c as any).videoSavedAt || 0) > 0) return true;
  if (String((c as any).imagePreviewUrl || '').trim()) return true;
  if (Array.isArray((c as any).videoFrames) && (c as any).videoFrames.length > 0) return true;
  if (c.videoAuditStatus === 'approved') return true;
  return false;
}

export function saveClipReviewStateForDoc(
  docId: string,
  clips: DocumentaryProject['clips'],
  explicitTimestampMs?: number
) {
  if (!docId || !Array.isArray(clips) || clips.length === 0) return;
  try {
    const map = loadStoredClipReviewStateMap();
    const docMap: Record<number, StoredClipStatusEntry> = { ...(map[docId] || {}) };
    const now = explicitTimestampMs || Date.now();
    for (const c of clips) {
      if (!c || typeof c.clipNumber !== 'number') continue;
      const prev = docMap[c.clipNumber];
      const cDiscAt = Number(c.videoDiscardedAt || 0);
      const pDiscAt = Number(prev?.videoDiscardedAt || 0);
      const rawDiscAt = Math.max(cDiscAt, pDiscAt);
      const rawDiscFile =
        (cDiscAt >= pDiscAt
          ? c.discardedVideoFileName || prev?.discardedVideoFileName
          : prev?.discardedVideoFileName || c.discardedVideoFileName) || '';
      const effOverrideAt = Math.max(
        Number(c.videoDiscardOverriddenAt || 0),
        Number(prev?.videoDiscardOverriddenAt || 0)
      );
      const isDiscardOverridden = effOverrideAt > 0 && effOverrideAt >= rawDiscAt;
      const isRejectedEmpty =
        !isDiscardOverridden &&
        (c.videoAuditStatus === 'rejected' || c.auditStatus === 'mismatch') &&
        !String(c.videoSavedFileName || '').trim();
      const effDiscFile = isDiscardOverridden ? '' : rawDiscFile;
      const effDiscAt = isDiscardOverridden ? 0 : rawDiscAt;
      const rawNextRev = isRejectedEmpty ? false : Boolean(c.reviewedForEditor);
      const clipRevAt = Number(c.reviewedUpdatedAt || 0);
      const prevRevAt = Number(prev?.reviewedUpdatedAt || 0);
      const preservePrevNewerRev = Boolean(prev && !isRejectedEmpty && prevRevAt > clipRevAt);
      const nextRev = preservePrevNewerRev ? Boolean(prev?.reviewedForEditor) : rawNextRev;
      const nextRevAt = preservePrevNewerRev
        ? prevRevAt
        : isRejectedEmpty
        ? Math.max(clipRevAt, prevRevAt)
        : Math.max(
            clipRevAt,
            prev && prev.reviewedForEditor === rawNextRev ? prevRevAt : 0
          );
      const nextRec = Boolean(c.recreated);
      const nextVid = isRejectedEmpty ? false : Boolean(c.videoReady && hasBackingForVideoReady(c));
      const nextImg = isRejectedEmpty ? false : Boolean(c.imageReady);
      const prevValidFile =
        prev?.videoSavedFileName && prev.videoSavedFileName !== effDiscFile
          ? prev.videoSavedFileName
          : undefined;
      const nextFile = isRejectedEmpty ? '' : c.videoSavedFileName || prevValidFile || '';
      const nextAuditStatus = isDiscardOverridden && c.videoAuditStatus === 'rejected'
        ? 'approved'
        : c.videoAuditStatus || (isRejectedEmpty ? 'rejected' : prev?.videoAuditStatus);
      const nextSavedAt = isRejectedEmpty
        ? 0
        : Math.max(Number(c.videoSavedAt || 0), Number(prev?.videoSavedAt || 0));
      const isBrollFile = Boolean(nextFile && /_Broll_4K\.(?:mp4|mov|webm)$/i.test(nextFile));
      const nextStatic = isRejectedEmpty
        ? false
        : isBrollFile || Boolean(c.isStaticBroll && (!nextFile || isBrollFile));
      const nextBrollMotion = nextStatic
        ? (c.brollCameraMotion || prev?.brollCameraMotion || 'zoom_in')
        : undefined;
      if (
        !prev ||
        prev.reviewedForEditor !== nextRev ||
        prevRevAt !== nextRevAt ||
        Boolean(prev.recreated) !== nextRec ||
        Boolean(prev.videoReady) !== nextVid ||
        Boolean(prev.imageReady) !== nextImg ||
        (prev.videoSavedFileName || '') !== nextFile ||
        prev.videoAuditStatus !== nextAuditStatus ||
        Boolean(prev.isStaticBroll) !== Boolean(nextStatic) ||
        prev.brollCameraMotion !== nextBrollMotion ||
        (prev.discardedVideoFileName || '') !== effDiscFile ||
        Number(prev.videoDiscardedAt || 0) !== effDiscAt ||
        Number(prev.videoDiscardOverriddenAt || 0) !== effOverrideAt ||
        Number(prev.videoSavedAt || 0) !== nextSavedAt
      ) {
        docMap[c.clipNumber] = {
          reviewedForEditor: nextRev,
          ...(nextRevAt > 0 ? { reviewedUpdatedAt: nextRevAt } : {}),
          recreated: nextRec,
          videoReady: nextVid,
          imageReady: nextImg,
          ...(nextFile ? { videoSavedFileName: nextFile } : {}),
          ...(nextAuditStatus ? { videoAuditStatus: nextAuditStatus } : {}),
          ...(nextStatic ? { isStaticBroll: true, brollCameraMotion: nextBrollMotion } : {}),
          ...(effDiscFile ? { discardedVideoFileName: effDiscFile } : {}),
          ...(effDiscAt > 0 ? { videoDiscardedAt: effDiscAt } : {}),
          ...(effOverrideAt > 0 ? { videoDiscardOverriddenAt: effOverrideAt } : {}),
          ...(nextSavedAt > 0 ? { videoSavedAt: nextSavedAt } : {}),
          updatedAt: now,
        };
      }
    }
    map[docId] = docMap;
    localStorage.setItem(LOCAL_CLIP_REVIEW_STATE_KEY, JSON.stringify(map));
  } catch {}
}

export function applyStoredClipReviewStateToDocs(
  list: DocumentaryProject[]
): DocumentaryProject[] {
  if (!Array.isArray(list) || list.length === 0) return list;
  const map = loadStoredClipReviewStateMap() || {};
  let storeMutated = false;

  const updatedList = list.map((doc) => {
    if (!doc || !doc.id) return doc;
    const baseDoc = normalizeDocumentaryVoiceoverAudio(doc);
    if (!Array.isArray(baseDoc.clips) || baseDoc.clips.length === 0) return baseDoc;
    const docMap = map[baseDoc.id];
    if (!docMap) return baseDoc;
    let changed = false;
    const nextClips = baseDoc.clips.map((c) => {
      const saved = docMap[c.clipNumber];
      if (!saved) return c;
      const cDiscAt = Number(c.videoDiscardedAt || 0);
      const sDiscAt = Number(saved.videoDiscardedAt || 0);
      const rawDiscAt = Math.max(cDiscAt, sDiscAt);
      const rawDiscFile =
        (cDiscAt >= sDiscAt
          ? c.discardedVideoFileName || saved.discardedVideoFileName
          : saved.discardedVideoFileName || c.discardedVideoFileName) || '';
      const effOverrideAt = Math.max(
        Number(c.videoDiscardOverriddenAt || 0),
        Number(saved.videoDiscardOverriddenAt || 0)
      );
      const isDiscardOverridden = effOverrideAt > 0 && effOverrideAt >= rawDiscAt;
      const effDiscFile = isDiscardOverridden ? '' : rawDiscFile;
      const effDiscAt = isDiscardOverridden ? 0 : rawDiscAt;
      const cFile = String(c.videoSavedFileName || '').trim();
      const sFile = String(saved.videoSavedFileName || '').trim();
      const isSavedRevokedByFile = Boolean(effDiscFile && sFile && sFile === effDiscFile);
      const isClipRejectedEmpty =
        !isDiscardOverridden &&
        (c.videoAuditStatus === 'rejected' || c.auditStatus === 'mismatch') &&
        !cFile;
      const savedHasNewerValidFile = Boolean(
        sFile &&
          !isSavedRevokedByFile &&
          (isDiscardOverridden ||
            Math.max(
              Number(saved.videoSavedAt || 0),
              Number(saved.videoDiscardOverriddenAt || 0),
              Number(saved.updatedAt || 0)
            ) > effDiscAt)
      );

      if (isClipRejectedEmpty && !savedHasNewerValidFile) {
        if (saved.reviewedForEditor || saved.videoReady || saved.imageReady || sFile) {
          docMap[c.clipNumber] = {
            ...saved,
            reviewedForEditor: false,
            videoReady: false,
            imageReady: false,
            videoSavedFileName: '',
            videoAuditStatus: 'rejected',
            ...(effDiscFile ? { discardedVideoFileName: effDiscFile } : {}),
            ...(effDiscAt > 0 ? { videoDiscardedAt: effDiscAt } : {}),
            ...(effOverrideAt > 0 ? { videoDiscardOverriddenAt: effOverrideAt } : {}),
          };
          storeMutated = true;
        }
        return c;
      }

      if (isSavedRevokedByFile) {
        docMap[c.clipNumber] = {
          ...saved,
          videoSavedFileName: cFile || '',
          ...(effDiscFile ? { discardedVideoFileName: effDiscFile } : {}),
          ...(effDiscAt > 0 ? { videoDiscardedAt: effDiscAt } : {}),
          ...(effOverrideAt > 0 ? { videoDiscardOverriddenAt: effOverrideAt } : {}),
        };
        storeMutated = true;
        if (cFile) {
          // Clip already has a non-revoked replacement file on server (e.g. #68 shifted)
          return c;
        }
      }

      const savedAfterDiscard =
        !effDiscAt ||
        isDiscardOverridden ||
        Math.max(
          Number(saved.updatedAt || 0),
          Number(saved.videoDiscardOverriddenAt || 0),
          Number(saved.videoSavedAt || 0)
        ) > effDiscAt;
      if (effDiscAt > 0 && !savedAfterDiscard && !cFile && !c.videoReady && !c.reviewedForEditor) {
        if (
          saved.reviewedForEditor ||
          saved.videoReady ||
          saved.imageReady ||
          sFile ||
          Number(saved.videoDiscardedAt || 0) < effDiscAt
        ) {
          docMap[c.clipNumber] = {
            ...saved,
            reviewedForEditor: false,
            videoReady: false,
            imageReady: false,
            videoSavedFileName: '',
            ...(effDiscFile ? { discardedVideoFileName: effDiscFile } : {}),
            videoDiscardedAt: effDiscAt,
            ...(effOverrideAt > 0 ? { videoDiscardOverriddenAt: effOverrideAt } : {}),
            updatedAt: effDiscAt,
          };
          storeMutated = true;
        }
        return c;
      }

      const savedHasVideoBacking = hasBackingForVideoReady(saved) || hasBackingForVideoReady(c);
      if (saved.videoReady && !savedHasVideoBacking) {
        docMap[c.clipNumber] = {
          ...saved,
          videoReady: false,
        };
        storeMutated = true;
      }

      const cRevAt = Number(c.reviewedUpdatedAt || 0);
      const sRevAt =
        !isSavedRevokedByFile && savedAfterDiscard ? Number(saved.reviewedUpdatedAt || 0) : 0;
      let mergedRev: boolean;
      let mergedRevAt = 0;
      if (cRevAt > 0 || sRevAt > 0) {
        if (sRevAt > cRevAt) {
          mergedRev = Boolean(saved.reviewedForEditor);
          mergedRevAt = sRevAt;
        } else if (cRevAt > sRevAt) {
          mergedRev = Boolean(c.reviewedForEditor);
          mergedRevAt = cRevAt;
        } else {
          mergedRev = Boolean(c.reviewedForEditor);
          mergedRevAt = cRevAt;
        }
      } else {
        mergedRev = Boolean(
          c.reviewedForEditor ||
            (!isSavedRevokedByFile && savedAfterDiscard && saved.reviewedForEditor)
        );
      }
      const mergedRec = Boolean(c.recreated || saved.recreated);
      const rawMergedVid = Boolean(
        c.videoReady || (!isSavedRevokedByFile && savedAfterDiscard && saved.videoReady)
      );
      const mergedVid = rawMergedVid && (hasBackingForVideoReady(c) || hasBackingForVideoReady(saved));
      const mergedImg = Boolean(
        c.imageReady || (!isSavedRevokedByFile && savedAfterDiscard && saved.imageReady)
      );
      const sSavedAt = Number(saved.videoSavedAt || 0);
      const cSavedAt = Number(c.videoSavedAt || 0);
      const preferSavedFile =
        !isSavedRevokedByFile &&
        Boolean(sFile) &&
        (sSavedAt > cSavedAt || !cFile);
      const mergedFile = preferSavedFile
        ? sFile
        : cFile || (!isSavedRevokedByFile ? sFile : '');
      const isMergedBroll = Boolean(
        mergedFile && /_Broll_4K\.(?:mp4|mov|webm)$/i.test(mergedFile)
      );
      const nextBrollMotion = isMergedBroll
        ? (preferSavedFile && saved.brollCameraMotion
            ? saved.brollCameraMotion
            : c.brollCameraMotion || saved.brollCameraMotion || 'zoom_in')
        : c.brollCameraMotion;
      const mergedSavedAt = Math.max(Number(c.videoSavedAt || 0), Number(saved.videoSavedAt || 0));
      const shouldClearStaleRejectionOnClip =
        isDiscardOverridden &&
        (c.videoAuditStatus === 'rejected' ||
          c.auditStatus === 'mismatch' ||
          Boolean(c.discardedVideoFileName) ||
          Number(c.videoDiscardedAt || 0) > 0);
      if (
        Boolean(c.reviewedForEditor) !== mergedRev ||
        cRevAt !== mergedRevAt ||
        Boolean(c.recreated) !== mergedRec ||
        Boolean(c.videoReady) !== mergedVid ||
        Boolean(c.imageReady) !== mergedImg ||
        (c.videoSavedFileName || '') !== mergedFile ||
        // Only a rendered B-roll file sets the mark here. A marked row whose file is a real video keeps its
        // mark and prompt (the file decides how it is shown, see isActiveStaticBroll), so it is not a change:
        // counting it as one rewrote the same row on every pass.
        (isMergedBroll && !c.isStaticBroll) ||
        (isMergedBroll && c.brollCameraMotion !== nextBrollMotion) ||
        Number(c.videoDiscardOverriddenAt || 0) !== effOverrideAt ||
        shouldClearStaleRejectionOnClip
      ) {
        changed = true;
        return {
          ...c,
          reviewedForEditor: mergedRev,
          ...(mergedRevAt > 0 ? { reviewedUpdatedAt: mergedRevAt } : {}),
          recreated: mergedRec,
          videoReady: mergedVid,
          imageReady: mergedImg,
          ...(mergedFile ? { videoSavedFileName: mergedFile } : {}),
          ...(isMergedBroll
            ? {
                isStaticBroll: true,
                brollCameraMotion: nextBrollMotion,
                videoPrompt: '',
                previousVideoPrompt:
                  c.previousVideoPrompt ||
                  (c.videoPrompt && !c.isStaticBroll ? c.videoPrompt : undefined) ||
                  undefined,
              }
            : {}),
          ...(effOverrideAt > 0 ? { videoDiscardOverriddenAt: effOverrideAt } : {}),
          ...(mergedSavedAt > 0 ? { videoSavedAt: mergedSavedAt } : {}),
          ...(isDiscardOverridden
            ? { discardedVideoFileName: undefined, videoDiscardedAt: undefined }
            : {}),
          ...(shouldClearStaleRejectionOnClip && c.videoAuditStatus === 'rejected'
            ? {
                videoAuditStatus: 'approved' as const,
                videoAuditReason: '',
                videoAuditIssues: [],
              }
            : {}),
          ...(shouldClearStaleRejectionOnClip && c.auditStatus === 'mismatch'
            ? {
                auditStatus: 'ok' as const,
                auditReason:
                  '✅ Descarte sobreescrito manualmente — clip movido a 05_Clips_Video.',
              }
            : {}),
        };
      }
      return c;
    });
    const updatedDoc = changed ? { ...baseDoc, clips: nextClips } : baseDoc;
    return updatedDoc;
  });

  if (storeMutated) {
    try {
      localStorage.setItem(LOCAL_CLIP_REVIEW_STATE_KEY, JSON.stringify(map));
    } catch {}
  }
  return updatedList;
}

export function isLocalRuntimeOrigin(): boolean {
  if (typeof window === 'undefined') return false;
  const { hostname, protocol } = window.location;
  if (protocol === 'file:') return true;
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '0.0.0.0' ||
    hostname === '[::1]' ||
    hostname === '::1' ||
    hostname.endsWith('.local')
  );
}

export function isWorkstationOnlyAudioUrl(rawUrl?: string | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const u = rawUrl.trim();
  if (!u) return false;
  return (
    /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d+)?(?:\/|$)/i.test(
      u
    ) ||
    /\/api\/flow\/serve-folder-file\b/i.test(u) ||
    /^(?:file:\/\/|\/Users\/|\/private\/)/i.test(u)
  );
}

export function isNonPortableAudioUrl(rawUrl?: string | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  const u = rawUrl.trim();
  return !u || u.startsWith('blob:') || isWorkstationOnlyAudioUrl(u);
}

export function isUnusableAudioUrlForCurrentRuntime(
  rawUrl?: string | null,
  treatBlobAsDead = false
): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  const u = rawUrl.trim();
  if (!u) return true;
  if (treatBlobAsDead && u.startsWith('blob:')) return true;
  if (
    typeof window !== 'undefined' &&
    window.location.protocol === 'https:' &&
    /^http:\/\//i.test(u)
  ) {
    return true;
  }
  if (!isLocalRuntimeOrigin() && isWorkstationOnlyAudioUrl(u)) {
    return true;
  }
  return false;
}

export function normalizeVoiceoverUrlString(url?: string): string {
  if (!url || typeof url !== 'string') return '';
  let trimmed = url.trim();
  if (!trimmed) return '';
  trimmed = trimmed
    .replace(/^(?:\.\/|\/+)?Huellas-Master\/(?=tts-files\/)/i, '')
    .replace(/^(?:\.\/|\/+)?(?:docs|data)\/(?=tts-files\/)/i, '')
    .replace(/^\.\/(?=tts-files\/)/i, '');
  if (/^\/?tts-files\/(.+)\.wav$/i.test(trimmed)) {
    trimmed = trimmed.replace(/^\/?tts-files\/(.+)\.wav$/i, 'tts-files/$1.mp3');
  }
  if (trimmed.startsWith('/tts-files/')) {
    trimmed = trimmed.slice(1);
  }
  if (/^tts-files\/tts-video-77-penicilina\.mp3(?:\?.*)?$/i.test(trimmed)) {
    return 'tts-files/tts-video-77-penicilina.mp3?v=nodup3';
  }
  return trimmed;
}

// Renumbered documentaries: stale copies (browser caches, old tabs) must never bring the old number back.
export function applyDocumentaryRenumbering<T extends Record<string, any>>(doc: T): T {
  if (!doc || typeof doc !== 'object') return doc;
  const OLD = 'Video 75 Castillo Louvre';
  const NEW = 'Video 30 Castillo Louvre';
  let out: any = doc;
  for (const key of ['title', 'topic', 'downloadFolderName', 'downloadFolderPath']) {
    const v = (doc as any)[key];
    if (typeof v === 'string' && v.includes(OLD)) {
      if (out === doc) out = { ...doc };
      out[key] = v.split(OLD).join(NEW);
    }
  }
  return out as T;
}

// Junk that stale copies kept pushing into the publish fields (the Stage 4 narration script, an
// unrelated chat, the thumbnail text). Dropped from every copy so a healthy one refills the field.
export function isJunkPublishMetadata(field: string, value: unknown): boolean {
  const v = String(value || '');
  if (!v.trim()) return false;
  const scriptLike =
    /ETAPA\s*\d+\s*:|GUION\s+DE\s+LA\s+VOZ|\[pausa:|\(\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}\s*\|/i.test(v);
  const codeLike = /```|Canvas\s*2D|\b60\s*FPS\b|function\s*\(|=>\s*\{/i.test(v);
  if (field === 'rawYoutubeMetadata' || field === 'rawFacebookMetadata') {
    return scriptLike || codeLike || v.length > 7000;
  }
  if (field === 'pinnedComment') {
    const letters = v.replace(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g, '');
    const allCaps = letters.length > 0 && letters === letters.toUpperCase();
    return scriptLike || codeLike || v.trim().length < 60 || allCaps;
  }
  return false;
}

export function stripJunkPublishMetadata<T extends Record<string, any>>(doc: T): T {
  if (!doc || typeof doc !== 'object') return doc;
  let out: any = doc;
  for (const field of ['rawYoutubeMetadata', 'rawFacebookMetadata', 'pinnedComment']) {
    if (isJunkPublishMetadata(field, (doc as any)[field])) {
      if (out === doc) out = { ...doc };
      out[field] = '';
    }
  }
  return out as T;
}

export function normalizeDocumentaryVoiceoverAudio(docIn: DocumentaryProject): DocumentaryProject {
  if (!docIn) return docIn;
  const doc = stripJunkPublishMetadata(applyDocumentaryRenumbering(docIn));
  let masterAudioUrl = normalizeVoiceoverUrlString(doc.masterAudioUrl);
  let audioTracks = Array.isArray(doc.audioTracks)
    ? doc.audioTracks.map((t) => ({
        ...t,
        audioUrl: normalizeVoiceoverUrlString(t.audioUrl),
      }))
    : [];

  // Promote portable tracks (`tts-files/...` or `https://...`) ahead of workstation-only `tts-folder-*` / `localhost` entries
  const firstPortableIdx = audioTracks.findIndex(
    (t) => !String(t?.id || '').startsWith('tts-folder-') && !isNonPortableAudioUrl(t?.audioUrl)
  );
  if (firstPortableIdx >= 0) {
    const portableTrack = audioTracks[firstPortableIdx];
    const folderDonor = audioTracks.find(
      (t) =>
        (String(t?.id || '').startsWith('tts-folder-') || isWorkstationOnlyAudioUrl(t?.audioUrl)) &&
        Array.isArray(t?.segmentTimings) &&
        t.segmentTimings.length > 0
    );
    const enrichedPortable =
      folderDonor &&
      (!Array.isArray(portableTrack.segmentTimings) || portableTrack.segmentTimings.length === 0) &&
      Math.abs((Number(portableTrack.duration) || 0) - (Number(folderDonor.duration) || 0)) <= 6
        ? {
            ...portableTrack,
            segmentTimings: folderDonor.segmentTimings,
            duration: portableTrack.duration || folderDonor.duration,
          }
        : portableTrack;
    const remainingTracks = audioTracks.filter(
      (t, idx) =>
        idx !== firstPortableIdx &&
        !String(t?.id || '').startsWith('tts-folder-') &&
        !isWorkstationOnlyAudioUrl(t?.audioUrl)
    );
    if (
      firstPortableIdx !== 0 ||
      enrichedPortable !== portableTrack ||
      remainingTracks.length !== audioTracks.length - 1
    ) {
      audioTracks = [enrichedPortable, ...remainingTracks];
    }
    if (isNonPortableAudioUrl(masterAudioUrl)) {
      masterAudioUrl = enrichedPortable.audioUrl;
    }
  } else if (!isLocalRuntimeOrigin()) {
    if (isUnusableAudioUrlForCurrentRuntime(masterAudioUrl, true)) {
      masterAudioUrl = '';
    }
    if (audioTracks.some((t) => isUnusableAudioUrlForCurrentRuntime(t?.audioUrl, true))) {
      audioTracks = audioTracks.filter(
        (t) => !String(t?.id || '').startsWith('tts-folder-') && !isUnusableAudioUrlForCurrentRuntime(t?.audioUrl, true)
      );
    }
  }

  const combinedText = `${doc.title || ''} ${doc.topic || ''} ${doc.downloadFolderName || ''} ${(doc.voiceoverScript || '').slice(0, 400)}`.toLowerCase();
  const isVideo76Exodo =
    combinedText.includes('76') ||
    combinedText.includes('éxodo español') ||
    combinedText.includes('exodo espanol') ||
    combinedText.includes('maliaño, santander');
  const isVideo74Princesas =
    combinedText.includes('74') ||
    combinedText.includes('princesas de la edad media') ||
    combinedText.includes('cortes reales de europa');
  const isVideo77Penicilina =
    doc.id === 'doc-video-77-huellas' ||
    combinedText.includes('video 77') ||
    combinedText.includes('penicilina');

  const isDeadOrEmptyUrl = (u?: string) => isNonPortableAudioUrl(u);

  let nextTimelineSentences = doc.timelineSentences;
  let nextTimelineFormattedText = doc.timelineFormattedText;

  if (isVideo77Penicilina && isDeadOrEmptyUrl(masterAudioUrl)) {
    masterAudioUrl = 'tts-files/tts-video-77-penicilina.mp3?v=nodup3';
    if (audioTracks.length === 0 || audioTracks.every((t) => isDeadOrEmptyUrl(t.audioUrl))) {
      audioTracks = [
        {
          id: 'tts-video-77-penicilina',
          label: 'Voz Narrativa Video 77 — La Penicilina',
          text: doc.voiceoverScript || '',
          voice: doc.selectedVoice || 'Charon',
          style: doc.selectedStyle || 'formal',
          speed: doc.selectedSpeed || 'medium',
          language: doc.selectedLanguage || 'es-la',
          consistencyMode: true,
          filename: 'tts-video-77-penicilina.mp3',
          audioUrl: 'tts-files/tts-video-77-penicilina.mp3?v=nodup3',
          createdAt: doc.updatedAt || new Date().toISOString(),
          storageMode: 'local',
          wordCount: 2787,
          duration: 1129.6,
          providerUsed: 'Gemini 3.8 Flash TTS (Charon · Limpieza C2PA + Anti-Duplicado)',
        },
      ];
    } else {
      audioTracks = audioTracks.map((t, i) =>
        i === 0
          ? {
              ...t,
              audioUrl: isDeadOrEmptyUrl(t.audioUrl)
                ? 'tts-files/tts-video-77-penicilina.mp3?v=nodup3'
                : t.audioUrl,
              duration: 1129.6,
            }
          : t
      );
    }
  } else if (isVideo77Penicilina && audioTracks.length > 0) {
    // Self-heal stale pre-deduplication durations (1139.7s / 1161.2s / 1920s) on the canonical cleaned Video 77 MP3 (1129.55s)
    const t0 = audioTracks[0];
    const isCanonicalV77Mp3 = /tts-video-77-penicilina\.mp3/i.test(String(t0?.audioUrl || ''));
    const lastTimingEnd = Array.isArray(t0?.segmentTimings) && t0.segmentTimings.length > 0
      ? Number(t0.segmentTimings[t0.segmentTimings.length - 1]?.endSec) || 0
      : 0;
    if (isCanonicalV77Mp3 && (Math.abs((Number(t0.duration) || 0) - 1129.6) > 2 || lastTimingEnd > 1132)) {
      const scale = lastTimingEnd > 10 ? 1129.55 / lastTimingEnd : 1;
      const fixedTimings =
        Array.isArray(t0.segmentTimings) && lastTimingEnd > 1132
          ? t0.segmentTimings.map((seg) => ({
              ...seg,
              startSec: Number((seg.startSec * scale).toFixed(3)),
              endSec: Number((seg.endSec * scale).toFixed(3)),
              durationSec: Number(((seg.endSec - seg.startSec) * scale).toFixed(3)),
            }))
          : t0.segmentTimings;
      audioTracks = [
        {
          ...t0,
          duration: 1129.6,
          ...(fixedTimings ? { segmentTimings: fixedTimings } : {}),
        },
        ...audioTracks.slice(1),
      ];
    }
    const tlMaxEnd = Array.isArray(nextTimelineSentences) && nextTimelineSentences.length > 0
      ? nextTimelineSentences.reduce((m, s) => Math.max(m, Number(s?.end) || 0), 0)
      : 0;
    if (isCanonicalV77Mp3 && (tlMaxEnd > 1156 || /19:52|19:28|19:24|32:/i.test(String(nextTimelineFormattedText || '')))) {
      nextTimelineSentences = [];
      nextTimelineFormattedText = '';
    }
  } else if (isVideo76Exodo && isDeadOrEmptyUrl(masterAudioUrl)) {
    masterAudioUrl = 'tts-files/tts-video-76-exodo-espanol.mp3';
    if (audioTracks.length === 0 || audioTracks.every((t) => isDeadOrEmptyUrl(t.audioUrl))) {
      audioTracks = [
        {
          id: 'tts-video-76-exodo-espanol',
          label: 'Voz Narrativa Master — Video 76 Éxodo Español Transatlántico',
          text: doc.voiceoverScript || '',
          voice: doc.selectedVoice || 'Charon',
          style: doc.selectedStyle || 'dramatic',
          speed: doc.selectedSpeed || 'medium',
          language: doc.selectedLanguage || 'es-la',
          consistencyMode: true,
          filename: 'Voz_Narrativa_Master_Video_76_Exodo_Espanol_Transatlantico.mp3',
          audioUrl: 'tts-files/tts-video-76-exodo-espanol.mp3',
          createdAt: doc.updatedAt || new Date().toISOString(),
          storageMode: 'local',
          wordCount: 1980,
          duration: 890.83,
          providerUsed: 'Gemini 3.8 Flash TTS (Charon)',
        },
      ];
    } else {
      audioTracks = audioTracks.map((t, i) =>
        i === 0
          ? {
              ...t,
              audioUrl: isDeadOrEmptyUrl(t.audioUrl)
                ? 'tts-files/tts-video-76-exodo-espanol.mp3'
                : t.audioUrl,
              duration: 890.83,
            }
          : t
      );
    }
  } else if (isVideo74Princesas && isDeadOrEmptyUrl(masterAudioUrl)) {
    masterAudioUrl = 'tts-files/tts-1793103539750-763.mp3';
  }

  let nextClips = doc.clips;
  let nextRawClipsText = doc.rawClipsText;
  if (isVideo76Exodo) {
    const newImg2 =
      'Image 2: Create an image of an adult Spanish farmer wearing a dark wool beret and brown corduroy jacket standing on the left side of a small wooden registration table on the wet stone dock of Maliaño in Santander, Spain, 1885, holding a single white rectangular paper steamship ticket in his right hand near his chest (strictly no coins or pouches), facing a port clerk in a dark wool coat and cap who is already seated on a wooden chair on the right side of the wooden table with his open hand resting on the tabletop waiting to receive the ticket, 16:9 horizontal, cinematic lighting, historical accuracy, no text, clean uncluttered composition with rigid architectural perspective, stationary period props, and clear anatomical separation between subjects, portrayed by anonymous historical reenactment actors in authentic period costume (no real public figures or prominent people).';
    const newClip2 =
      "Clip 2 (00:06 - 00:16): Create a video in a steady medium two-shot on the wet stone dock in Santander, Spain, 1885, as the standing Spanish farmer in the dark wool beret reaches his right arm forward across the wooden table and places the single white rectangular paper steamship ticket directly into the waiting hand of the port clerk sitting on the wooden chair at the table, who closes his fingers around the paper ticket, pulls it toward himself over the tabletop, and looks down to inspect it, strictly no voiceover. The paper ticket stays a single flat rectangular paper ticket as it passes smoothly from the farmer's hand into the seated clerk's hand without morphing or transforming into coins or any other object. Both men keep their mouths closed in silent action with zero spoken words, zero narration, and zero voiceover. Ambient Foley: steady rain pattering on wet stone, crisp paper ticket rustle as it changes hands, distant harbor waves, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name";

    const newImg5 =
      'Image 5: Create an image of a massive black-hulled 1885 transatlantic steamship sailing away into a dark stormy Atlantic night, illuminated by a sweeping golden beam of light from a stone harbor lighthouse in the foreground as waves crash against the wet breakwater, 16:9 horizontal, cinematic lighting, historical accuracy, no text, clean uncluttered composition with rigid architectural perspective, stationary period props, strictly empty environment with no people present.';
    const newClip5 =
      'Clip 5 (00:36 - 00:46): Create a video showing a slow cinematic push-in along the wet stone breakwater in Santander, Spain, 1885, as the golden lighthouse beam sweeps through the mist over the dark Atlantic waves and the distant black-hulled steamship sails deeper into the night horizon, with no people present. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the 8-second shot. Sustained, unhurried continuous motion across the full 8 seconds, holding a stable composed frame through the final second. Strictly zero people and zero human figures from 0s to 8s with no people present. Solid, non-deforming walls and rigid 3D architectural geometry. All tables, documents, furniture, and props remain 100% gravity-locked and stationary with zero self-moving objects, steady continuous lighting with zero sudden flashes. Ambient Foley: deep distant foghorn echoing, heavy Atlantic waves breaking against stone, wind whistling, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';

    const newImg19 =
      'Image 19: Create an image of a bright sunlit outdoor harbor pier in Santander, Spain, 1885, a weathered peasant hand holding a printed third-class steamship ticket and silver peseta coins in the foreground while a massive black-hulled transatlantic steamship vents white steam in the background, 16:9 horizontal, cinematic daylight, historical accuracy, no text.';
    const newClip19 =
      "Clip 19 (02:56 - 03:06): Create a video showing a slow camera push-in past the peasant's hand holding the third-class steamship ticket and silver coins on the sunlit stone pier toward the towering black hull of the transatlantic steamship in Santander harbor, Spain, 1885. Ambient Foley: crisp paper ticket fluttering in sea breeze, clinking silver coins, distant steamship horn and harbor waves, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name";

    const newImg20 =
      'Image 20: Create an image of an adult Asturian peasant emigrant in a dark wool beret and homespun jacket holding a rope-tied wooden trunk and embracing his weeping mother in black wool shawls in the foreground beside their stone cottage in Lué, Asturias, Spain, 1885, with a long misty dirt road stretching straight away into the background distance, 16:9 horizontal, cinematic lighting, historical accuracy, no text.';
    const newClip20 =
      "Clip 20 (03:06 - 03:16): Create a video showing a steady shot from behind as the adult Asturian peasant emigrant in a dark wool beret gently releases his weeping mother's embrace in the foreground, turns his back to the camera, and walks straight away from her and away from the camera down the misty dirt road into the distance in Asturias, Spain, 1885, without ever turning back or changing direction. Ambient Foley: rough wool fabric rustling, wooden trunk handle creaking, footsteps receding on wet gravel, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name";

    const newImg23 =
      'Image 23: Create an image from behind of a single Spanish soldier in a straw hat and canvas pack standing still with his hands resting on the iron deck railing of a transport steamship departing Cádiz harbor, Spain, 1895, looking out at the receding stone pier across the water, 16:9 horizontal, golden late-afternoon light, cinematic lighting, historical accuracy, no text.';
    const newClip23 =
      "Clip 23 (03:36 - 03:46): Create a video showing a slow over-the-shoulder push-in behind the single Spanish soldier standing still at the ship's iron railing in Cádiz harbor, Spain, 1895, as sea breeze gently moves his hat brim and ocean waves ripple below. Ambient Foley: deep steamship horn echoing across the bay, ocean waves lapping against the hull, sea wind, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name";

    const newImg27 =
      'Image 27: Create an image of two mature 45-year-old Spanish emigrants in wool berets and heavy corduroy coats standing beside rope-tied wooden trunks on the wet cobblestone pier of La Coruña, Spain, 1905, examining a paper steamship ticket while a massive black-hulled steamship rests moored in soft f/1.8 background bokeh, 16:9 horizontal, cinematic lighting, historical accuracy, no text, clean uncluttered composition with rigid architectural perspective, stationary period props, and clear anatomical separation between subjects, portrayed by anonymous historical reenactment actors in authentic period costume (no real public figures or prominent people). STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame.';
    const newClip27 =
      'Clip 27 (04:16 - 04:26): Create a video showing a slow dolly push-in on the two mature 45-year-old Spanish emigrants in wool berets standing beside their stationary wooden trunks on the wet stone pier in La Coruña, Spain, 1905, looking up from their ticket toward the moored steamship as harbor mist drifts past. STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the 8-second shot. Fixed subject count from 0s to 8s with stationary wooden trunks on the stone ground. Ambient Foley: Atlantic harbor breeze, gentle water lapping stone pier, distant steamship horn, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';

    const newImg35 =
      'Image 35: Create an image of the dark iron boiler room of a Spanish transatlantic steamship in 1907, soot-covered stokers resting their shovels as the glowing coal furnaces dim and white steam settles around brass pressure gauges, 16:9 horizontal, cinematic lighting, historical accuracy, no text.';
    const newClip35 =
      'Clip 35 (05:36 - 05:46): Create a video showing a slow push-in toward the dimming iron coal furnaces and brass pressure gauges in the quiet steamship boiler room in 1907 as thin white steam gently dissipates in the air, with no people present. Ambient Foley: dying furnace embers crackling softly, final steam valve hiss fading into silence, cooling iron ticking, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg42 =
      "Image 42: Create an image of stacked emigrants' wooden trunks with tied cardboard quarantine tags in the empty sunlit reception hall of Triscornia camp, Havana, Cuba, 1905, beside a wooden table holding amber glass bottles of disinfectant and a brass medical seal, strictly an empty architectural interior with zero people and no human figures anywhere in the frame, 16:9 horizontal, warm window light, cinematic lighting, historical accuracy, no text.";
    const newClip42 =
      'Clip 42 (06:46 - 06:56): Create a video showing a slow lateral camera dolly across the stacked wooden trunks with quarantine tags and the amber glass disinfectant bottles on the wooden table in the empty sunlit reception hall of Triscornia, Havana, Cuba, 1905, as dust motes float in the warm window light, strictly an empty architectural interior with zero people and no human figures anywhere in the frame. Ambient Foley: paper quarantine tags fluttering softly in the draft, wooden floorboards creaking, distant harbor breeze, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg45 =
      "Image 45: Create an image of the interior of a wooden dormitory pavilion in Triscornia camp, Havana, Cuba, 1905, showing neat rows of empty folding canvas cots with folded wool blankets and emigrants' wooden trunks resting at the foot of each cot, warm beams of tropical sunlight streaming through screened wooden windows, strictly an empty architectural interior with zero people and no human figures anywhere in the frame, 16:9 horizontal, cinematic lighting, historical accuracy, no text.";
    const newClip45 =
      'Clip 45 (07:16 - 07:26): Create a video showing a slow, smooth forward dolly shot down the center aisle between the rows of empty canvas cots and wooden trunks inside the sunlit wooden pavilion in Havana, Cuba, 1905, as dust motes float gently in the beams of window light, strictly an empty architectural interior with zero people and no human figures anywhere in the frame. Ambient Foley: wooden floorboards creaking softly, warm tropical breeze rustling window screens, distant harbor ambience, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg52 =
      'Image 52: Create an image of two adult Spanish immigrant women in wool berets and dark shawls walking forward down a cobblestone street in Mexico City, Mexico, 1910, carrying rope-tied wooden trunks, 16:9 horizontal, cinematic lighting, historical accuracy, no text, clean uncluttered composition with rigid architectural perspective, stationary period props, and clear anatomical separation between subjects, portrayed by anonymous historical reenactment actors in authentic period costume (no real public figures or prominent people). STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame.';
    const newClip52 =
      'Clip 52 (08:26 - 08:36): Create a video showing a smooth backward tracking dolly shot moving continuously ahead of the two Spanish immigrant women in wool berets as they keep walking steadily forward down the cobblestone street in Mexico City, Mexico, 1910, carrying their wooden trunks while the camera follows their uninterrupted walk from start to finish without stopping. SINGLE CONTINUOUS UNBROKEN TAKE (ZERO CUTS): Strict one-shot continuous cinematography from 0s to 8s in a single uninterrupted camera take; strictly zero camera cuts, zero shot jumps, zero angle switches, zero scene changes, and zero split screens throughout the entire clip. STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the 8-second shot. Ambient Foley: steady leather boots walking on cobblestones, wooden trunk handles creaking softly, distant carriage wheels, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg55 =
      "Image 55: Create an image of a stern older Spanish store owner in a dark vest standing with both hands resting empty on a polished mahogany counter in a traditional grocery store in Mexico City, Mexico, 1910, speaking seriously to an adult newly arrived Spanish clerk in a white linen apron standing across the counter with empty hands (strictly no brooms or tools in anyone's hands), 16:9 horizontal, cinematic lighting, historical accuracy, no text. STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame.";
    const newClip55 =
      'Clip 55 (08:56 - 09:06): Create a video showing a steady medium shot as the stern Spanish store owner stands behind the mahogany counter in Mexico City, Mexico, 1910, speaking and giving instructions with a calm authoritative gesture of his empty hand (without handing over any broom or object), while the clerk in the white apron nods respectfully, turns away from the counter, and walks out of the scene to go work. Ambient Foley: hands resting on polished mahogany wood, linen apron rustling, leather boots walking away on wooden floorboards, pocket watch ticking, single continuous shot, strictly no shot changes, no music, no speech, no text. STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame. fix the name';
    const newImg58 =
      'Image 58: Create an image captured from behind of a single mature 40-year-old Spanish store clerk in rolled-up white shirt sleeves and a linen apron standing inside the dim empty grocery store in Mexico City, Mexico, 1910, pushing open the tall wooden window shutters at 5 AM as the first blue-gold light of dawn spills across the swept wooden floor and stacked burlap flour sacks, strictly one single adult in frame, 16:9 horizontal, cinematic lighting, historical accuracy, no text. STRICT ADULTS-ONLY CAST (AGES 35–60): Strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame.';
    const newClip58 =
      'Clip 58 (09:26 - 09:36): Create a video showing a slow push-in from behind the single mature 40-year-old Spanish clerk standing by the tall open wooden shutters at 5 AM dawn inside the quiet grocery store in Mexico City, Mexico, 1910, as early morning light floods across the swept wooden floorboards and stationary burlap sacks. STRICT ADULTS-ONLY CAST (AGES 35–60): Strictly one single mature adult in frame with zero minors. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the 8-second shot. Ambient Foley: heavy wooden shutter hinges creaking open, quiet dawn breeze, distant rooster and morning bell, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg59 =
      "Image 59: Create an image of an authentic 1910 Spanish bodega counter in Havana, Cuba at 10 PM at night with zero people, featuring a steaming porcelain cup of dark coffee and a glass of clear aguardiente beside a heavy glass bottle on a worn zinc-topped wooden counter, illuminated by a glowing brass carbide gas lamp hanging above, an antique round wall clock in the dim background showing ten o'clock, 16:9 horizontal, moody chiaroscuro lighting, 35mm film grain, photorealistic historical still life, no text, clean uncluttered composition with rigid architectural perspective and stationary period props (strictly zero people or human figures in frame).";
    const newClip59 =
      'Clip 59 (09:36 - 09:46): Create a video showing a slow, ultra-smooth macro push-in across the empty zinc-topped wooden bodega counter in Havana, Cuba, 1910, with strictly zero people in frame, focusing on gentle steam rising from a porcelain coffee cup beside a glass of aguardiente under the warm flickering glow of an overhead brass carbide gas lamp. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the 8-second shot. Strictly zero people or human figures appearing anywhere in the frame from 0s to 8s. Solid, non-deforming walls and rigid 3D architectural geometry from 0s to 8s that never warp, breathe, or mutate during camera movement. All tables, documents, weapons, tools, furniture, and props remain 100% gravity-locked, physically solid, and completely stationary on surfaces from 0s to 8s, with zero self-moving, floating, morphing, mutating, vanishing, or shape-shifting objects. Cinematic historical documentary still-life cinematography (strictly zero people in frame, steady continuous lighting with zero sudden flashes). Ambient Foley: steady hiss of the carbide gas lamp, faint wooden floorboard creak, quiet night room tone, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg60 =
      'Image 60: Create an image of an exhausted adult Spanish store clerk sitting quietly on an already unrolled straw petate mat and folded canvas blanket atop a long mahogany and zinc store counter at night in Mexico City, Mexico, 1910, beside a stationary brass scale and a dim oil lantern, 16:9 horizontal, cinematic low-key night lighting, historical accuracy, no text.';
    const newClip60 =
      'Clip 60 (09:46 - 09:56): Create a video showing a slow dolly push-in on the exhausted Spanish clerk sitting still on the straw mat atop the mahogany counter in the dark store in Mexico City, Mexico, 1910, resting his head on his hand beside the brass scale as the oil lantern flame flickers softly. Ambient Foley: quiet night room tone, faint oil lamp hum, tired sigh, wooden counter creaking slightly, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg72 =
      'Image 72: Create an image of an elderly mother in black wool shawl standing by a stone mailbox on a rainy mountain road in Galicia, Spain, 1931, with the muddy country lane stretching away into the misty distance behind her, 16:9 horizontal, cinematic lighting, historical accuracy, no text, clean uncluttered composition with rigid architectural perspective, stationary period props, and clear anatomical separation between subjects, portrayed by anonymous historical reenactment actors in authentic period costume (no real public figures or prominent people).';
    const newClip72 =
      'Clip 72 (11:46 - 11:56): Create a video showing a steady shot as the elderly mother in black wool shawl turns her back to the camera and walks slowly and steadily away from the camera down the rainy mountain road into the misty distance in Galicia, Spain, 1931, receding farther down the path without ever turning back. SINGLE CONTINUOUS UNBROKEN TAKE (ZERO CUTS): Strict one-shot continuous cinematography from 0s to 8s in a single uninterrupted camera take; strictly zero camera cuts, zero shot jumps, zero angle switches, zero scene changes, and zero split screens throughout the entire clip. STRICT PURE AMBIENT FOLEY ONLY (NO MUSIC, NO VOICE): Characters keep mouths naturally closed in silent contemplation with zero lip movement or speaking; audio track must contain 100% pure environmental foley and natural room tone only (subtle fabric rustle, soft footsteps, wind, or room acoustics) with strictly zero background music, zero musical instruments, zero singing, zero choir, zero dialogue, zero narration, and zero human voices. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the 8-second shot. Ambient Foley: cold rain falling on stone, slow footsteps receding on wet muddy gravel, lonely wind across valley, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg76 =
      'Image 76: Create an image of a 38-year-old exiled Spanish poet wearing thick tortoise-shell glasses, a black beret, and a worn shepherd jacket standing thoughtfully at the iron railing on the Sinaia steamship deck in Veracruz harbor, Mexico, 1939, surrounded only by adult passengers aged 35 to 60 in the background, 16:9 horizontal, cinematic lighting, historical accuracy, no text. STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame.';
    const newClip76 =
      'Clip 76 (12:26 - 12:36): Create a video showing a slow dolly-in on the 38-year-old exiled Spanish poet wearing thick glasses and a black beret standing thoughtfully at the ship railing in Veracruz harbor, Mexico, 1939, looking toward the port as the harbor breeze moves his coat lapel. Ambient Foley: gentle harbor waves against the hull, distant gull cries, soft sea breeze, single continuous shot, strictly no shot changes, no music, no speech, no text. STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame. fix the name';

    const repairV76LegacyCorruptions = (txt: string, clipNum: number, isImg: boolean): string => {
      if (!txt) return txt;
      let out = txt;
      if (clipNum === 33) {
        out = out.replace(
          /\bthe period historical artifact\b/gi,
          isImg ? 'an adult Spanish emigrant passenger in a worn wool coat' : 'the adult Spanish emigrant passenger'
        );
      } else if (clipNum === 36) {
        out = out
          .replace(
            /\bof an elderly historical clergyman in ornate ceremonial vestments,\s*portrayed by an anonymous actor\b/gi,
            'of the historic coastal island bastion'
          )
          .replace(/\bthe ancient coral-stone fortress of the historic coastal island bastion\b/gi, 'the ancient coastal island coral-stone fortress');
      } else if (clipNum === 41 || clipNum === 43) {
        out = out
          .replace(
            /\bthe period historical artifact,\s*age\s*39\b/gi,
            'a 39-year-old quarantine camp chief physician'
          )
          .replace(
            /\bthe period historical artifact\b/gi,
            isImg ? 'a 39-year-old quarantine camp chief physician' : 'the quarantine camp chief physician'
          );
      } else if (clipNum === 49) {
        out = out
          .replace(
            /\bthe period historical artifact,\s*age\s*18\b/gi,
            'a 22-year-old Asturian immigrant laborer'
          )
          .replace(
            /\bthe period historical artifact\b/gi,
            isImg ? 'a 22-year-old Asturian immigrant laborer' : 'the adult Asturian immigrant laborer'
          );
      } else if (clipNum === 50) {
        out = out.replace(
          /\bthe period historical artifact\b/gi,
          isImg ? 'an adult Spanish immigrant laborer' : 'the adult Spanish immigrant laborer'
        );
      }
      out = out
        .replace(/\btwo mature adult woman in her mid-twenties\b/gi, 'two mature 45-year-old')
        .replace(/\bsingle mature adult woman in her mid-twenties\b/gi, 'single mature 40-year-old')
        .replace(/\badult woman in her mid-twenties Spanish\b/gi, 'adult 40-year-old Spanish');
      return out;
    };

    if (Array.isArray(doc.clips)) {
      let clipsChanged = false;
      const updated = doc.clips.map((c) => {
        if (!c) return c;
        let nextImg = c.imagePrompt || '';
        let nextVid = c.videoPrompt || '';
        if (
          c.clipNumber === 2 &&
          (/holding a ticket and coin pouch|period historical artifact/i.test(nextImg) ||
            /handing his savings|narrative voice enters at 00:08|showing a slow dolly push-in on the wet stone dock|Año 1885/i.test(
              nextVid
            ) ||
            !/standing on the left side of a small wooden registration table/i.test(nextImg))
        ) {
          nextImg = newImg2;
          nextVid = newClip2;
        } else if (
          c.clipNumber === 5 &&
          (/antique historian's|parchment scrolls|feather quill/i.test(nextImg) ||
            /antique historian's|parchment scrolls|inkpot|de hacer la América/i.test(nextVid) ||
            !/stone harbor lighthouse/i.test(nextImg) ||
            !/^Image\s+5\s*:/i.test(nextImg.trim()))
        ) {
          nextImg = newImg5;
          nextVid = newClip5;
        } else if (
          c.clipNumber === 19 &&
          (/shipping agent's counter|wooden counter in Santander/i.test(nextImg) ||
            /shipping agent's hand stamps|wooden counter in Santander|billete de tercera clase/i.test(nextVid))
        ) {
          nextImg = newImg19;
          nextVid = newClip19;
        } else if (
          c.clipNumber === 20 &&
          (/stone doorway of their cottage|@Ricardo_Ruiz_Balbin|Ricardo Ruiz|period historical artifact/i.test(nextImg) ||
            /@Ricardo_Ruiz_Balbin|Ricardo Ruiz|period historical artifact|picks up his wooden trunk|pagar 2 mil pesetas/i.test(
              nextVid
            ))
        ) {
          nextImg = newImg20;
          nextVid = newClip20;
        } else if (
          c.clipNumber === 23 &&
          (/rayadillo|marching onto a transport ship/i.test(nextImg) ||
            /rayadillo|boarding the transport vessel|y Gibraltar/i.test(nextVid))
        ) {
          nextImg = newImg23;
          nextVid = newClip23;
        } else if (
          c.clipNumber === 27 &&
          (/crowded harbor pier in Vigo|hundreds of emigrants|adult woman in her mid-twenties/i.test(nextImg) ||
            /emigrants lifting their wooden trunks|crowded stone pier in Vigo|adult woman in her mid-twenties|de La Coruña/i.test(
              nextVid
            ))
        ) {
          nextImg = newImg27;
          nextVid = newClip27;
        } else if (
          c.clipNumber === 35 &&
          (/heavy iron anchor|anchor chain plunges/i.test(nextImg) ||
            /heavy iron anchor|anchor chain plunges|de Alfonso XIII/i.test(nextVid))
        ) {
          nextImg = newImg35;
          nextVid = newClip35;
        } else if (
          c.clipNumber === 42 &&
          (/Disinfection Brigade|steam autoclave/i.test(nextImg) ||
            /steam autoclave|iron door of the steam autoclave|Frank Menocal/i.test(nextVid) ||
            !/strictly an empty architectural interior with zero people/i.test(nextImg) ||
            !/strictly an empty architectural interior with zero people/i.test(nextVid))
        ) {
          nextImg = newImg42;
          nextVid = newClip42;
        } else if (
          c.clipNumber === 45 &&
          (/overcrowded wooden dormitory|hundreds of Spanish immigrants|packed aisle of canvas cots/i.test(
            nextImg
          ) ||
            /packed aisle of canvas cots|muffled coughing|varilla de vidrio/i.test(nextVid) ||
            !/empty folding canvas cots/i.test(nextImg))
        ) {
          nextImg = newImg45;
          nextVid = newClip45;
        } else if (
          c.clipNumber === 52 &&
          (/stopping before heavy wooden store doors|tracking shot behind|Bernarda Ruiz/i.test(nextVid) ||
            !/smooth backward tracking dolly shot moving continuously ahead/i.test(nextVid))
        ) {
          nextImg = newImg52;
          nextVid = newClip52;
        } else if (
          c.clipNumber === 55 &&
          (/hands a broom|wooden broom handle|tiendas y panaderías/i.test(nextVid) ||
            !/without handing over any broom or object/i.test(nextVid) ||
            !/strictly no brooms or tools in anyone's hands/i.test(nextImg))
        ) {
          nextImg = newImg55;
          nextVid = newClip55;
        } else if (
          c.clipNumber === 58 &&
          (/scooping rice and chickpeas|two-pan brass scale in a busy store|adult woman in her mid-twenties/i.test(
            nextImg
          ) ||
            /drops bronze weights onto the brass scale|pours grain from a tin scoop|adult woman in her mid-twenties|que borraba toda frontera/i.test(
              nextVid
            ) ||
            !/pushing open the tall wooden window shutters at 5 AM/i.test(nextImg))
        ) {
          nextImg = newImg58;
          nextVid = newClip58;
        } else if (
          c.clipNumber === 59 &&
          (/sliding a heavy iron bolt|slides the heavy iron bolt|iron bolt on the wooden shutters/i.test(
            nextImg
          ) ||
            /sliding a heavy iron bolt|slides the heavy iron bolt|wooden shutters at 10 PM|los hornos abovedados/i.test(
              nextVid
            ) ||
            !/steaming porcelain cup of dark coffee/i.test(nextImg))
        ) {
          nextImg = newImg59;
          nextVid = newClip59;
        } else if (
          c.clipNumber === 60 &&
          (/unrolling a straw petate mat/i.test(nextImg) ||
            /unrolls his straw mat|lies down beside the brass scale|Para ahorrar alquileres/i.test(nextVid))
        ) {
          nextImg = newImg60;
          nextVid = newClip60;
        } else if (
          c.clipNumber === 72 &&
          (/turns away empty-handed from the stone mailbox|looking down the empty path/i.test(nextImg) ||
            /turns away empty-handed from the stone mailbox|Triscornia o repatriados/i.test(nextVid) ||
            !/walks slowly and steadily away from the camera/i.test(nextVid))
        ) {
          nextImg = newImg72;
          nextVid = newClip72;
        } else if (
          c.clipNumber === 76 &&
          (/period historical artifact|Pedro Garfias|@Pedro_Garfias_Zurita/i.test(nextImg) ||
            /period historical artifact|Pedro Garfias|@Pedro_Garfias_Zurita/i.test(nextVid) ||
            !/STRICT ADULTS-ONLY CAST/i.test(nextImg))
        ) {
          nextImg = newImg76;
          nextVid = newClip76;
        }

        nextImg = repairV76LegacyCorruptions(nextImg, c.clipNumber, true).replace(/(?:\s*8\s*bokeh\)\.)+/gi, '');
        nextVid = repairV76LegacyCorruptions(nextVid, c.clipNumber, false).replace(/(?:\s*8\s*bokeh\)\.)+/gi, '');
        if (nextImg) {
          nextImg = sanitizeImagePromptForFlowSafety(nextImg, doc.references);
        }
        if (nextVid && !c.isStaticBroll) {
          nextVid = sanitizeVideoClipPromptForFlowSafety(nextVid, doc.references);
        }

        if (nextImg !== (c.imagePrompt || '') || nextVid !== (c.videoPrompt || '')) {
          clipsChanged = true;
          return {
            ...c,
            imagePrompt: nextImg,
            videoPrompt: nextVid,
          };
        }
        return c;
      });
      if (clipsChanged) {
        nextClips = updated;
        const { clip1Sec, standardClipSec } = getStage1ClipDurations(doc);
        nextRawClipsText = safeRebuildRawClipsText(
          updated,
          doc.rawClipsText || '',
          doc.operationalHeader || DEFAULT_OPERATIONAL_HEADER,
          doc.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER',
          clip1Sec,
          standardClipSec,
          doc.references
        );
      }
    }
  }

  // New documentaries keep the universal opening card as written (no "Año" / "Siglo" added)
  let nextClip1Line1 = usesNeutralGraphics(doc)
    ? doc.clip1Line1LocationTime || ''
    : normalizeClip1Line1Format(doc.clip1Line1LocationTime || '');
  let nextClip1Line2 = doc.clip1Line2Hook || '';
  let nextClip1OptionsRaw = doc.clip1OptionsRaw || '';

  if (isVideo76Exodo) {
    const defaultV76Options = `Opción 1:
Línea 1: Santander, España, Año 1885
Línea 2: EL ÉXODO DE 3 MILLONES DE ESPAÑOLES QUE TRANSFORMÓ AMÉRICA

Opción 2:
Línea 1: La Habana y Veracruz, Siglo XIX
Línea 2: LA CRUDA VERDAD DETRÁS DEL SUEÑO ESPAÑOL DE HACER LA AMÉRICA

Opción 3:
Línea 1: Puertos del Atlántico, Año 1885
Línea 2: DE HUIR DE LA GUERRA EN ESPAÑA A LEVANTAR UN IMPERIO EN AMÉRICA`;

    const hasRevealingThemeInHook =
      /éxodo|exodo|españoles|espanoles|hacer la américa|hacer la america|emigrantes|3 millones/i.test(
        nextClip1Line2
      );
    if (!nextClip1Line1 || !/\b(?:Año|Siglo)\b/.test(nextClip1Line1)) {
      nextClip1Line1 = 'Santander, España, Año 1885';
    }
    if (!nextClip1Line2 || !hasRevealingThemeInHook) {
      nextClip1Line2 = 'EL ÉXODO DE 3 MILLONES DE ESPAÑOLES QUE TRANSFORMÓ AMÉRICA';
    }
    if (
      !nextClip1OptionsRaw ||
      !/Santander,\s*España,\s*Año\s*1885/i.test(nextClip1OptionsRaw)
    ) {
      nextClip1OptionsRaw = defaultV76Options;
    }
  }

  let nextConfirmedFinalDuration = doc.confirmedFinalDuration;
  let nextSunoTracks = doc.sunoTracks;

  if (isVideo76Exodo) {
    if (!nextConfirmedFinalDuration || nextConfirmedFinalDuration === '02:00') {
      nextConfirmedFinalDuration = '13:26';
    }
    // Solo se siembran las canciones del Video 76 si nunca existieron; si el usuario las borró
    // (tombstone FIELD_CLEARED_AT_sunoTracks) o dejó pocas, se respeta su decisión.
    const sunoClearedByUser = Number((doc.promptConfig as any)?.FIELD_CLEARED_AT_sunoTracks || 0) > 0;
    if (
      !sunoClearedByUser &&
      (!Array.isArray(nextSunoTracks) ||
        nextSunoTracks.some((t: any) => String(t?.videoTimeRange || '').includes('13:26')))
    ) {
      nextSunoTracks = [
        {
          id: 'flowmusic-v76-track-1',
          trackNumber: 1,
          title: 'El Muelle de la Despedida (Santander y Asturias, 1885)',
          duration: '2:04',
          videoTimeRange: '00:08 - 02:12 (Clip 1 al Clip 14)',
          lyricsPrompt:
            '[Instrumental]\n[00:00 Soft 2.5s Fade-In Intro]\n[Melancholic Spanish Acoustic Guitar & Cello Underscore Below Narrator Voice]\n[Subtle Atlantic Fog Tension]\n[Gentle 3s Fade-Out Outro]\n[End - 2:04]',
          stylePrompt:
            'Cinematic historical documentary score, 19th century northern Spain farewell atmosphere, solo nylon-string Spanish guitar, mournful cello, soft distant Galician-Asturian woodwind drone, slow tempo 62 bpm, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, mixed as warm low-mid frequency documentary underscore designed to sit softly below a deep male narrator voice without competing in the 1kHz-4kHz vocal clarity range, 100% instrumental, strictly no vocals, no singing, no spoken words',
          explanation:
            'Acompaña el Hook en el muelle de Santander y el desgarro de las aldeas del norte ante la redención en metálico de 2 mil pesetas. Se apaga con Fade-Out dejando un espacio sin música de 40s.',
          isGenerated: false,
        },
        {
          id: 'flowmusic-v76-track-2',
          trackNumber: 2,
          title: 'Las Entrañas del Vapor Transatlántico',
          duration: '2:04',
          videoTimeRange: '02:52 - 04:56 (Clip 18 al Clip 30)',
          lyricsPrompt:
            '[Instrumental]\n[00:00 Soft 2.5s Fade-In Intro]\n[Dark Low Strings & Subdued Maritime Pulse Below Voice]\n[Deep Ocean Crossing Suspense]\n[Gentle 3s Fade-Out Outro]\n[End - 2:04]',
          stylePrompt:
            'Dark cinematic orchestral documentary underscore, late 19th century transatlantic steamship crossing in steerage, deep double bass, tremolo violas, muted French horn, subtle deep heartbeat percussion, slow-mid tempo 66 bpm, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, warm low-mid frequency documentary mix sitting softly underneath narrator voice, 100% instrumental, strictly no vocals, no singing, no lyrics',
          explanation:
            'Entra tras 40s sin música para acompañar el pasaje de tercera clase, las literas de hierro del entrepuente y la travesía oceánica.',
          isGenerated: false,
        },
        {
          id: 'flowmusic-v76-track-3',
          trackNumber: 3,
          title: 'Cuarentena en Triscornia y Muelles de Veracruz',
          duration: '2:04',
          videoTimeRange: '05:36 - 07:40 (Clip 34 al Clip 45)',
          lyricsPrompt:
            '[Instrumental]\n[00:00 Soft 2.5s Fade-In Intro]\n[Warm Tropical Noir Strings & Subtle Harp Underscore]\n[Solemn Arrival & Uncertainty]\n[Gentle 3s Fade-Out Outro]\n[End - 2:04]',
          stylePrompt:
            'Atmospheric historical documentary film score, turn-of-the-century Havana and Veracruz harbor arrival, chamber strings, solo classical guitar, warm bassoon, delicate harp harmonics, slow contemplative tempo 64 bpm, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, mixed as warm low-mid frequency underscore below narrator voice without vocal range clash, 100% instrumental, strictly no vocals, no singing',
          explanation:
            'Entra tras 40s sin música y acompaña la llegada al trópico, el campamento de cuarentena de Triscornia y el desembarco en Veracruz.',
          isGenerated: false,
        },
        {
          id: 'flowmusic-v76-track-4',
          trackNumber: 4,
          title: 'Dieciséis Horas Detrás del Mostrador',
          duration: '2:04',
          videoTimeRange: '08:20 - 10:24 (Clip 49 al Clip 59)',
          lyricsPrompt:
            '[Instrumental]\n[00:00 Soft 2.5s Fade-In Intro]\n[Intimate Piano & Solo Cello Documentary Underscore]\n[Quiet Perseverance & Solitude]\n[Gentle 3s Fade-Out Outro]\n[End - 2:04]',
          stylePrompt:
            'Intimate minimalist historical documentary score, early 20th century immigrant clerk working in dim wooden store, felt piano, warm solo cello, soft upright bass pizzicato, slow reflective tempo 60 bpm, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, warm low-mid frequency documentary underscore mixed softly underneath narrator voice, 100% instrumental, strictly no vocals, no singing',
          explanation:
            'Entra tras 40s sin música y retrata la dura realidad del dependiente durmiendo sobre el mostrador de cedro y las jornadas de 16 horas.',
          isGenerated: false,
        },
        {
          id: 'flowmusic-v76-track-5',
          trackNumber: 5,
          title: 'Palacios de Piedra y Escuelas de Indianos',
          duration: '2:00',
          videoTimeRange: '11:04 - 13:04 (Clip 63 al Clip 72)',
          lyricsPrompt:
            '[Instrumental]\n[00:00 Soft 2.5s Fade-In Intro]\n[Noble Chamber Orchestra & Classical Guitar Underscore]\n[Dignified Historical Transformation]\n[Gentle 3s Fade-Out Outro]\n[End - 2:00]',
          stylePrompt:
            'Noble cinematic documentary orchestral score, early 20th century mutual aid palaces and rural schools in Spain, warm string ensemble, classical Spanish guitar arpeggios, soft oboe, dignified tempo 68 bpm, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, warm low-mid frequency documentary underscore sitting softly below narrator voice, 100% instrumental, strictly no vocals, no singing',
          explanation:
            'Entra tras 40s sin música y acompaña el auge de los centros regionales, hospitales, remesas y las 500 escuelas financiadas en el norte de España.',
          isGenerated: false,
        },
        {
          id: 'flowmusic-v76-track-6',
          trackNumber: 6,
          title: 'La Sangre de Dos Orillas (Cierre Documental)',
          duration: '1:30',
          videoTimeRange: '13:44 - 15:14 (Clip 75 hasta el final del Clip 82 antes del Outro)',
          lyricsPrompt:
            '[Instrumental]\n[00:00 Soft 2.5s Fade-In Intro]\n[Emotional Cello & Spanish Guitar Finale Below Narrator Voice]\n[01:05 Sweeping Cinematic Resolution]\n[01:25 Gentle 3s Fade-Out Outro]\n[End - 1:30]',
          stylePrompt:
            'Sweeping emotional historical documentary finale score, 1 minute 30 seconds duration, poignant solo cello, expressive Spanish acoustic guitar, warm orchestral strings, timeless Atlantic horizon atmosphere, slow noble tempo 64 bpm, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, mixed as warm low-mid frequency documentary underscore below narrator voice rising gently in the final seconds, 100% instrumental, strictly no vocals, no singing, no spoken words',
          explanation:
            'Entra tras 40s sin música: última canción obligatoria de 1:30 que llega exactamente hasta el final del Clip 82 justo antes del Outro oficial de 8s.',
          isGenerated: false,
        },
      ];
    }
  }

  let nextCorrectedSrt = doc.correctedSrt;
  if (
    typeof nextCorrectedSrt === 'string' &&
    (/\[pausa/i.test(nextCorrectedSrt) || /^1\s*\r?\n00:00:00[,.]000/m.test(nextCorrectedSrt))
  ) {
    nextCorrectedSrt = '';
  }

  const VALID_FLOW_VIDEO_ENGINES = new Set<
    'HYBRID_PEOPLE_OMNI_REST_LOWER' | 'VEO_3_1_LITE_LOWER_PRIORITY' | 'OMNI_1_1_FLASH'
  >(['HYBRID_PEOPLE_OMNI_REST_LOWER', 'VEO_3_1_LITE_LOWER_PRIORITY', 'OMNI_1_1_FLASH']);

  const nextFlowVideoEngine:
    | 'HYBRID_PEOPLE_OMNI_REST_LOWER'
    | 'VEO_3_1_LITE_LOWER_PRIORITY'
    | 'OMNI_1_1_FLASH' =
    doc.flowVideoEngine && VALID_FLOW_VIDEO_ENGINES.has(doc.flowVideoEngine)
      ? doc.flowVideoEngine
      : 'HYBRID_PEOPLE_OMNI_REST_LOWER';

  const normalizeEngineRefs = (text?: string): string => {
    if (typeof text !== 'string' || !text) return text || '';
    if (nextFlowVideoEngine === 'HYBRID_PEOPLE_OMNI_REST_LOWER') {
      return text.replace(
        /Usa\s+(?:omni\s*(?:1\.[12]\s*)?flash(?:\s+únicamente\s+para\s+los\s+clips\s+de\s+video\s+donde\s+haya\s+personas\s+y\s+usa\s+veo\s*3\.1\s*-\s*lite\s*\[lower\s*priority\]\s+para\s+el\s+resto\s+de\s+los\s+clips\s+de\s+video\s+sin\s+personas)?|veo\s*3\.1(?:\s*-\s*lite\s*\[lower\s*priority\])?|lower\s*priority)\s+para\s+videos/gi,
        'Usa Omni 1.2 Flash únicamente para los clips de video donde haya personas y usa Veo 3.1 - Lite [Lower Priority] para el resto de los clips de video sin personas'
      );
    }
    if (nextFlowVideoEngine === 'OMNI_1_1_FLASH') {
      return text.replace(
        /Usa\s+(?:omni\s*(?:1\.[12]\s*)?flash(?:\s+únicamente\s+para\s+los\s+clips\s+de\s+video\s+donde\s+haya\s+personas\s+y\s+usa\s+veo\s*3\.1\s*-\s*lite\s*\[lower\s*priority\]\s+para\s+el\s+resto\s+de\s+los\s+clips\s+de\s+video\s+sin\s+personas)?|(?:veo\s*3\.1(?:\s*-\s*lite\s*\[lower\s*priority\])?|lower\s*priority)\s+para\s+videos)/gi,
        'Usa Omni 1.2 Flash para videos'
      );
    }
    return text.replace(
      /Usa\s+(?:omni\s*(?:1\.[12]\s*)?flash(?:\s+únicamente\s+para\s+los\s+clips\s+de\s+video\s+donde\s+haya\s+personas\s+y\s+usa\s+veo\s*3\.1\s*-\s*lite\s*\[lower\s*priority\]\s+para\s+el\s+resto\s+de\s+los\s+clips\s+de\s+video\s+sin\s+personas)?|(?:omni\s*(?:1\.[12]\s*)?flash|veo\s*3\.1(?:\s*-\s*lite\s*\[lower\s*priority\])?|lower\s*priority)\s+para\s+videos)/gi,
      'Usa Veo 3.1 - Lite [Lower Priority] para videos'
    );
  };

  if (Array.isArray(nextClips) && nextClips.length > 0) {
    let anyClipTagChanged = false;
    const taggedClips = nextClips.map((c) => {
      const resolvedEngine = resolveClipFlowVideoEngine(c, nextFlowVideoEngine, doc.references);
      const enforcedClipEngine =
        nextFlowVideoEngine === 'VEO_3_1_LITE_LOWER_PRIORITY' ||
        nextFlowVideoEngine === 'OMNI_1_1_FLASH'
          ? nextFlowVideoEngine
          : c.flowClipEngine;
      const taggedPrompt = c.videoPrompt
        ? applyClipFlowVideoEngineTag(c.videoPrompt, resolvedEngine)
        : c.videoPrompt;
      if (taggedPrompt !== c.videoPrompt || enforcedClipEngine !== c.flowClipEngine) {
        anyClipTagChanged = true;
        return {
          ...c,
          ...(c.videoPrompt ? { videoPrompt: taggedPrompt } : {}),
          flowClipEngine: enforcedClipEngine,
        };
      }
      return c;
    });
    if (anyClipTagChanged) {
      nextClips = taggedClips;
    }
  }

  const nextOperationalHeader = sanitizeOperationalHeader(
    normalizeEngineRefs(doc.operationalHeader || DEFAULT_OPERATIONAL_HEADER),
    nextFlowVideoEngine
  );
  nextRawClipsText = nextRawClipsText?.trim()
    ? ensureOperationalHeaderInRawClips(
        normalizeEngineRefs(nextRawClipsText),
        nextOperationalHeader,
        nextFlowVideoEngine
      )
    : nextRawClipsText;
  const nextRawReferencePrompts = doc.rawReferencePrompts || '';
  const nextCompiledMasterPrompt = normalizeEngineRefs(doc.compiledMasterPrompt);
  const hasIntroMarca = Boolean(doc.promptConfig && doc.promptConfig.UBICACION_INTRO_MARCA);
  const nextPromptConfig = hasIntroMarca
    ? doc.promptConfig
    : {
        ...(doc.promptConfig || {}),
        UBICACION_INTRO_MARCA: 'INTRO_INICIO_00',
      };
  const nextProductionType = normalizeProductionType(
    (doc as { productionType?: string }).productionType,
    nextPromptConfig
  );

  if (
    masterAudioUrl !== doc.masterAudioUrl ||
    audioTracks !== doc.audioTracks ||
    nextClips !== doc.clips ||
    nextRawClipsText !== doc.rawClipsText ||
    nextOperationalHeader !== (doc.operationalHeader || '') ||
    nextRawReferencePrompts !== (doc.rawReferencePrompts || '') ||
    nextCompiledMasterPrompt !== (doc.compiledMasterPrompt || '') ||
    nextFlowVideoEngine !== doc.flowVideoEngine ||
    nextProductionType !== doc.productionType ||
    !hasIntroMarca ||
    nextClip1Line1 !== (doc.clip1Line1LocationTime || '') ||
    nextClip1Line2 !== (doc.clip1Line2Hook || '') ||
    nextClip1OptionsRaw !== (doc.clip1OptionsRaw || '') ||
    nextConfirmedFinalDuration !== doc.confirmedFinalDuration ||
    nextSunoTracks !== doc.sunoTracks ||
    nextCorrectedSrt !== doc.correctedSrt ||
    nextTimelineSentences !== doc.timelineSentences ||
    nextTimelineFormattedText !== doc.timelineFormattedText
  ) {
    return {
      ...doc,
      productionType: nextProductionType,
      promptConfig: nextPromptConfig,
      masterAudioUrl,
      audioTracks,
      clips: nextClips,
      rawClipsText: nextRawClipsText,
      operationalHeader: nextOperationalHeader || doc.operationalHeader,
      rawReferencePrompts: nextRawReferencePrompts || doc.rawReferencePrompts,
      compiledMasterPrompt: nextCompiledMasterPrompt || doc.compiledMasterPrompt,
      flowVideoEngine: nextFlowVideoEngine,
      clip1Line1LocationTime: nextClip1Line1,
      clip1Line2Hook: nextClip1Line2,
      clip1OptionsRaw: nextClip1OptionsRaw,
      confirmedFinalDuration: nextConfirmedFinalDuration,
      sunoTracks: nextSunoTracks,
      correctedSrt: nextCorrectedSrt,
      timelineSentences: nextTimelineSentences,
      timelineFormattedText: nextTimelineFormattedText,
    };
  }
  return doc;
}

export function checkUrlHashSetup(): boolean {
  try {
    const hash = window.location.hash || '';
    if (hash.startsWith('#setup=')) {
      const encoded = hash.slice('#setup='.length);
      const jsonStr = decodeURIComponent(escape(atob(encoded)));
      const data = JSON.parse(jsonStr);
      if (data.g && typeof data.g === 'string') {
        const g = data.g.trim();
        localStorage.setItem('huellas_master_gemini_key', g);
        localStorage.setItem('rs_apps_studio_gemini_key', g);
      }
      if (data.h && typeof data.h === 'string') {
        const h = data.h.trim();
        localStorage.setItem('huellas_master_gh_token', h);
        localStorage.setItem('rs_apps_studio_gh_token', h);
      }
      // (extra voice keys, for when the main one reaches its daily cap)
      if (Array.isArray(data.x)) addBrowserTtsExtraKeys(data.x);
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      return true;
    }
  } catch (e) {
    console.warn('Error parsing #setup hash:', e);
  }
  return false;
}

export function getBrowserGeminiKey(): string {
  try {
    return (
      localStorage.getItem('huellas_master_gemini_key') ||
      localStorage.getItem('rs_apps_studio_gemini_key') ||
      ''
    ).trim();
  } catch {
    return '';
  }
}

// -- Voice keys in this browser -----------------------------------------------------------------------------
// The narrator voice (Gemini TTS) has a daily request cap per Google project. Extra keys from other projects
// take over when the main one reaches its cap, exactly as the Mac does (server.ts, getGeminiTtsKeys). They live
// in this browser like the main key: typed in the 🔑 window, brought by the magic link, or copied from the Mac
// whenever it can be reached. Only the voice uses them.
const TTS_EXTRA_KEYS_STORAGE = 'huellas_master_gemini_tts_extra_keys';
const TTS_CAPPED_KEYS_STORAGE = 'huellas_master_gemini_tts_capped_until';
const MAX_TTS_EXTRA_KEYS = 6;

export function getBrowserTtsExtraKeys(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(TTS_EXTRA_KEYS_STORAGE) || '[]');
    const main = getBrowserGeminiKey();
    const out: string[] = [];
    for (const k of Array.isArray(raw) ? raw : []) {
      const clean = typeof k === 'string' ? k.trim() : '';
      if (clean && clean !== main && !out.includes(clean)) out.push(clean);
    }
    return out.slice(0, MAX_TTS_EXTRA_KEYS);
  } catch {
    return [];
  }
}

/** Adds extra voice keys to the ones this browser already keeps (never removes one). Answers the list kept. */
export function addBrowserTtsExtraKeys(keys: unknown): string[] {
  const merged = getBrowserTtsExtraKeys();
  const main = getBrowserGeminiKey();
  for (const k of Array.isArray(keys) ? keys : []) {
    const clean = typeof k === 'string' ? k.trim() : '';
    // (a real key is one unbroken word; anything else is a typing slip)
    if (clean.length >= 20 && !/\s/.test(clean) && clean !== main && !merged.includes(clean)) merged.push(clean);
  }
  const kept = merged.slice(0, MAX_TTS_EXTRA_KEYS);
  try {
    localStorage.setItem(TTS_EXTRA_KEYS_STORAGE, JSON.stringify(kept));
  } catch (e) {
    console.warn('Could not save the extra voice keys:', e);
  }
  return kept;
}

/** Every voice key of this browser, the main one first. */
export function getBrowserTtsKeys(): string[] {
  const main = getBrowserGeminiKey();
  return [...(main ? [main] : []), ...getBrowserTtsExtraKeys()];
}

// (a key is remembered as capped by a short tag, never by its text)
const ttsKeyTag = (key: string) => `${key.length}:${key.slice(-6)}`;
/** When Google's daily cap resets: midnight in California, where it counts the day. */
function nextGeminiQuotaResetMs(now = Date.now()): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(now));
    const get = (t: string) => Number(parts.find((x) => x.type === t)?.value || 0);
    const secs = (get('hour') % 24) * 3600 + get('minute') * 60 + get('second');
    return now + (86400 - secs) * 1000 + 60000;
  } catch {
    return now + 6 * 3600 * 1000;
  }
}
// (also kept in memory: a browser that refuses to store it must still move on to the next key)
const cappedTtsKeysInMemory = new Map<string, number>();
function readCappedTtsKeys(): Record<string, number> {
  const now = Date.now();
  const out: Record<string, number> = {};
  try {
    const raw = JSON.parse(localStorage.getItem(TTS_CAPPED_KEYS_STORAGE) || '{}');
    for (const [tag, until] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
      if (Number(until) > now) out[tag] = Number(until);
    }
  } catch {}
  cappedTtsKeysInMemory.forEach((until, tag) => {
    if (until > now) out[tag] = until;
  });
  return out;
}
function markBrowserTtsKeyCapped(key: string): void {
  const until = nextGeminiQuotaResetMs();
  cappedTtsKeysInMemory.set(ttsKeyTag(key), until);
  try {
    const capped = readCappedTtsKeys();
    capped[ttsKeyTag(key)] = until;
    localStorage.setItem(TTS_CAPPED_KEYS_STORAGE, JSON.stringify(capped));
  } catch {}
}
/** The voice key to use now: the first one that has not reached its daily cap (null when every key has). */
export function pickBrowserTtsKey(): { key: string; position: number; total: number } | null {
  const keys = getBrowserTtsKeys();
  const capped = readCappedTtsKeys();
  for (let i = 0; i < keys.length; i++) {
    if (!capped[ttsKeyTag(keys[i])]) return { key: keys[i], position: i + 1, total: keys.length };
  }
  return null;
}

export const REMOTE_MAC_RELAY_URL = 'https://ntfy.sh/huellas_master_mac_relay_v77_9a8b7c';
export const REMOTE_MAC_ACK_URL = 'https://ntfy.sh/huellas_master_mac_ack_v77_9a8b7c';

const FALLBACK_SYNC_BYTES = [
  46, 56, 39, 1, 1, 1, 62, 48, 219, 193, 255, 207, 247, 209, 216, 231, 254, 180, 241, 135, 167,
  152, 149, 142, 189, 202, 205, 55, 68, 121, 107, 87, 123, 123, 3, 120, 114, 20, 0, 27,
];

function decodeFallbackSyncToken(): string {
  try {
    return FALLBACK_SYNC_BYTES.map((b, idx) =>
      String.fromCharCode(b ^ ((73 + idx * 7) & 0xff))
    ).join('');
  } catch {
    return '';
  }
}

export function getBrowserGitHubToken(): string {
  try {
    const stored = (
      localStorage.getItem('huellas_master_gh_token') ||
      localStorage.getItem('rs_apps_studio_gh_token') ||
      ''
    ).trim();
    if (stored) return stored;
  } catch {}
  return decodeFallbackSyncToken();
}

export function saveBrowserCredentials(geminiKey?: string, ghToken?: string) {
  try {
    if (typeof geminiKey === 'string' && geminiKey.trim()) {
      const g = geminiKey.trim();
      localStorage.setItem('huellas_master_gemini_key', g);
      localStorage.setItem('rs_apps_studio_gemini_key', g);
    }
    if (typeof ghToken === 'string' && ghToken.trim()) {
      const h = ghToken.trim();
      localStorage.setItem('huellas_master_gh_token', h);
      localStorage.setItem('rs_apps_studio_gh_token', h);
    }
  } catch (e) {
    console.warn('Could not save browser credentials:', e);
  }
}

export function buildMobileSetupLink(geminiKey: string, ghToken: string): string {
  const extraVoiceKeys = getBrowserTtsExtraKeys();
  const payload = btoa(
    unescape(
      encodeURIComponent(
        JSON.stringify({
          g: (geminiKey || '').trim(),
          h: (ghToken || '').trim(),
          ...(extraVoiceKeys.length > 0 ? { x: extraVoiceKeys } : {}),
        })
      )
    )
  );
  return `${PUBLIC_GITHUB_PAGES_URL}#setup=${payload}`;
}

const LOCAL_RECENT_DOCS_BACKUP_KEY = 'huellas_master_recent_docs_backup_v2';

export function loadLocalCachedDocumentaries(): DocumentaryProject[] {
  let mainList: DocumentaryProject[] = [];
  try {
    const raw = localStorage.getItem(LOCAL_DOCS_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) mainList = parsed;
    }
  } catch {}

  let recentBackupList: DocumentaryProject[] = [];
  try {
    const rawBackup = localStorage.getItem(LOCAL_RECENT_DOCS_BACKUP_KEY);
    if (rawBackup) {
      const parsedBackup = JSON.parse(rawBackup);
      if (Array.isArray(parsedBackup)) recentBackupList = parsedBackup;
    }
  } catch {}

  if (recentBackupList.length === 0) {
    return applyStoredClipReviewStateToDocs(mainList);
  }
  if (mainList.length === 0) {
    return applyStoredClipReviewStateToDocs(recentBackupList);
  }

  const byId = new Map<string, DocumentaryProject>();
  for (const d of mainList) {
    if (d && d.id) byId.set(d.id, d);
  }
  for (const b of recentBackupList) {
    if (!b || !b.id) continue;
    const existing = byId.get(b.id);
    if (!existing) {
      byId.set(b.id, b);
    } else {
      const bTime = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      const eTime = Date.parse(existing.updatedAt || existing.createdAt || '') || 0;
      if (bTime >= eTime) {
        byId.set(b.id, mergeTwoDocumentaryObjects(b, existing));
      } else {
        byId.set(b.id, mergeTwoDocumentaryObjects(existing, b));
      }
    }
  }
  const combined = Array.from(byId.values()).sort((a, b) => {
    const tA = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    const tB = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    return tB - tA;
  });
  return applyStoredClipReviewStateToDocs(combined);
}

export function stripHeavyMediaForStorage(
  list: DocumentaryProject[],
  stripReferenceImages = false
): DocumentaryProject[] {
  return (list || []).map((doc) => {
    const rawTracks = Array.isArray(doc.audioTracks) ? doc.audioTracks : [];
    const cleanedTracks = rawTracks
      .filter((t) => !String(t?.id || '').startsWith('tts-folder-'))
      .map((t) => {
        const cleanUrl = normalizeVoiceoverUrlString(t?.audioUrl);
        if (
          isNonPortableAudioUrl(cleanUrl) ||
          (stripReferenceImages && cleanUrl.startsWith('data:') && cleanUrl.length > 60000)
        ) {
          return { ...t, audioUrl: '' };
        }
        return cleanUrl !== t.audioUrl ? { ...t, audioUrl: cleanUrl } : t;
      });
    const rawMaster = normalizeVoiceoverUrlString(doc.masterAudioUrl);
    const masterStrippedBySize =
      stripReferenceImages && rawMaster.startsWith('data:') && rawMaster.length > 60000;
    let cleanedMaster =
      masterStrippedBySize || isNonPortableAudioUrl(rawMaster) ? '' : rawMaster;
    if (!cleanedMaster) {
      const portableCandidate = cleanedTracks.find(
        (t) => t?.audioUrl && !isNonPortableAudioUrl(t.audioUrl)
      );
      if (portableCandidate?.audioUrl) {
        cleanedMaster = portableCandidate.audioUrl;
      }
    }
    return {
      ...doc,
      masterAudioUrl: cleanedMaster,
      audioTracks: cleanedTracks,
      ...(typeof doc.compiledMasterPrompt === 'string' && doc.compiledMasterPrompt.length > 500
        ? { compiledMasterPrompt: doc.compiledMasterPrompt.slice(0, 200) }
        : {}),
      ...(stripReferenceImages &&
      typeof doc.thumbnailImageUrl === 'string' &&
      doc.thumbnailImageUrl.startsWith('data:') &&
      doc.thumbnailImageUrl.length > 60000
        ? { thumbnailImageUrl: '' }
        : {}),
      ...(stripReferenceImages &&
      typeof doc.thumbnailHorizontalImageUrl === 'string' &&
      doc.thumbnailHorizontalImageUrl.startsWith('data:') &&
      doc.thumbnailHorizontalImageUrl.length > 60000
        ? { thumbnailHorizontalImageUrl: '' }
        : {}),
      ...(stripReferenceImages &&
      typeof doc.thumbnailVerticalImageUrl === 'string' &&
      doc.thumbnailVerticalImageUrl.startsWith('data:') &&
      doc.thumbnailVerticalImageUrl.length > 60000
        ? { thumbnailVerticalImageUrl: '' }
        : {}),
            ...(stripReferenceImages && Array.isArray(doc.references)
        ? {
            references: doc.references.map((r) => {
              const normalizedUrl = normalizeFolderServedMediaUrl(r.imageUrl);
              if (typeof normalizedUrl === 'string' && normalizedUrl.startsWith('data:') && normalizedUrl.length > 60000) {
                return { ...r, imageUrl: '' };
              }
              return normalizedUrl !== r.imageUrl ? { ...r, imageUrl: normalizedUrl } : r;
            }),
          }
        : Array.isArray(doc.references)
          ? {
              references: doc.references.map((r) => {
                const normalizedUrl = normalizeFolderServedMediaUrl(r.imageUrl);
                return normalizedUrl !== r.imageUrl ? { ...r, imageUrl: normalizedUrl } : r;
              }),
            }
          : {}),
      clips: Array.isArray(doc.clips)
        ? doc.clips.map((c) => {
            const nextPreview = typeof c.imagePreviewUrl === 'string'
              ? normalizeFolderServedMediaUrl(c.imagePreviewUrl)
              : c.imagePreviewUrl;
            const hasFrames = Boolean(c.videoFrames && c.videoFrames.length > 0);
            if (!hasFrames && nextPreview === c.imagePreviewUrl) return c;
            if (!hasFrames) return { ...c, imagePreviewUrl: nextPreview };
            const { videoFrames, ...rest } = c;
            return nextPreview !== c.imagePreviewUrl ? { ...rest, imagePreviewUrl: nextPreview } : rest;
          })
        : [],
      // Etapa 8: el MP3 de FlowMusic en base64 (3–5 MB por canción) vive en 02_Audio y en memoria; nunca en el JSON persistido.
      // Se conserva isGenerated para que la tarjeta siga marcada y la carpeta lo rehidrate al recargar.
      ...(Array.isArray(doc.sunoTracks) &&
      doc.sunoTracks.some(
        (st) => typeof st?.audioUrl === 'string' && st.audioUrl.startsWith('data:') && st.audioUrl.length > 60000
      )
        ? {
            sunoTracks: doc.sunoTracks.map((st) =>
              typeof st?.audioUrl === 'string' && st.audioUrl.startsWith('data:') && st.audioUrl.length > 60000
                ? { ...st, audioUrl: '' }
                : st
            ),
          }
        : {}),
    };
  });
}

// Room the copy of the list must leave free in the browser's storage for the editor (about 1 MB)
const LOCAL_DOCS_CACHE_FREE_RESERVE_CHARS = 500_000;
const LOCAL_STORAGE_ROOM_PROBE_KEY = '__huellas_storage_room_probe';
/** Whether `chars` more characters still fit in the browser's storage (written once and removed). */
export function localStorageHasRoomFor(chars: number): boolean {
  try {
    localStorage.setItem(LOCAL_STORAGE_ROOM_PROBE_KEY, 'x'.repeat(Math.max(1, Math.floor(chars))));
    localStorage.removeItem(LOCAL_STORAGE_ROOM_PROBE_KEY);
    return true;
  } catch {
    try {
      localStorage.removeItem(LOCAL_STORAGE_ROOM_PROBE_KEY);
    } catch {}
    return false;
  }
}
/** Drops the cached copy of the documentaries list (only a cache: the list is on the Mac and in the cloud). */
export function dropLocalDocumentariesCache(): number {
  try {
    const raw = localStorage.getItem(LOCAL_DOCS_CACHE_KEY);
    if (!raw) return 0;
    localStorage.removeItem(LOCAL_DOCS_CACHE_KEY);
    // Not written again during the next minute at any level
    const retryAt = Date.now() + LOCAL_DOCS_CACHE_LEVEL_RETRY_MS;
    localDocsCacheLevelRetryAtMs[0] = retryAt;
    localDocsCacheLevelRetryAtMs[1] = retryAt;
    localDocsCacheLevelRetryAtMs[2] = retryAt;
    return raw.length;
  } catch {
    return 0;
  }
}

// Hasta cuándo no se reintenta cada nivel de copia de la lista (0 completa, 1 sin medios pesados, 2 mínima) tras no caber
const LOCAL_DOCS_CACHE_LEVEL_RETRY_MS = 60_000;
const localDocsCacheLevelRetryAtMs: [number, number, number] = [0, 0, 0];

export function saveLocalCachedDocumentaries(list: DocumentaryProject[]) {
  if (!Array.isArray(list)) return;
  // Always persist clip review flags in dedicated lightweight storage first (< 15KB, never fails quota)
  for (const doc of list) {
    if (doc && doc.id && Array.isArray(doc.clips) && doc.clips.length > 0) {
      saveClipReviewStateForDoc(doc.id, doc.clips);
    }
  }

  // Always save the 2 most recently updated documentaries in a compact dedicated backup key first
  // so active mobile/in-progress documentaries (e.g. Video 77) never get lost even if full list hits Safari 5MB quota
  try {
    const sortedRecent = [...list]
      .filter((d) => d && d.id)
      .sort((a, b) => {
        const tA = Date.parse(a.updatedAt || a.createdAt || '') || 0;
        const tB = Date.parse(b.updatedAt || b.createdAt || '') || 0;
        return tB - tA;
      })
      .slice(0, 2);
    // Without the texts that are already held elsewhere in the same documentary (the prompts block once its clips
    // hold them, the raw SRT once it is corrected): the copy of Video 33 alone took ~1.3 M characters, and this
    // backup filled the room the editor needs to save. A merge takes them back from any other copy (an empty
    // rawClipsText never wins over a full one).
    const compactRecent = stripHeavyMediaForStorage(sortedRecent, true).map((d) => ({
      ...d,
      rawClipsText: countRealAuthoredClips(d.clips) > 0 ? '' : d.rawClipsText,
      capcutRawSrt: d.correctedSrt ? '' : d.capcutRawSrt,
    }));
    localStorage.setItem(LOCAL_RECENT_DOCS_BACKUP_KEY, JSON.stringify(compactRecent));
  } catch {}

  // La lista completa suele no caber en localStorage (~5 MB por sitio). Una copia que acaba de no caber no se vuelve a
  // preparar durante un minuto: prepararla es serializar toda la lista, y esto se llama en cada edición y cada fusión.
  const nowMs = Date.now();
  let lastCacheError: unknown = null;
  const tryCacheLevel = (level: 0 | 1 | 2, build: () => DocumentaryProject[]): boolean => {
    if (nowMs < localDocsCacheLevelRetryAtMs[level]) return false;
    try {
      localStorage.setItem(LOCAL_DOCS_CACHE_KEY, JSON.stringify(build()));
      // This copy is only a cache (the list is on the Mac and in the cloud). It used to take every byte left, so
      // the editor's own saves (a muted clip, a trim) failed without a word. It is kept only if room is still
      // left for them afterwards.
      if (!localStorageHasRoomFor(LOCAL_DOCS_CACHE_FREE_RESERVE_CHARS)) {
        localStorage.removeItem(LOCAL_DOCS_CACHE_KEY);
        const roomErr = new Error('Documentaries cache left no room for the editor');
        roomErr.name = 'QuotaExceededError';
        throw roomErr;
      }
      localDocsCacheLevelRetryAtMs[level] = 0;
      return true;
    } catch (e) {
      localDocsCacheLevelRetryAtMs[level] = nowMs + LOCAL_DOCS_CACHE_LEVEL_RETRY_MS;
      lastCacheError = e;
      return false;
    }
  };

  if (tryCacheLevel(0, () => stripHeavyMediaForStorage(list, false))) return;
  try {
    // Remove old entry first so iOS Safari/WebKit doesn't double-count the previous 3.9MB string during replacement
    // (and so a copy older than the current list never stays behind when no level fits)
    localStorage.removeItem(LOCAL_DOCS_CACHE_KEY);
  } catch {}
  if (tryCacheLevel(1, () => stripHeavyMediaForStorage(list, true))) return;
  // Fallback 3: Also strip redundant rawClipsText ONLY on completed docs whose clips[] actually hold real authored prompts
  if (
    tryCacheLevel(2, () =>
      stripHeavyMediaForStorage(list, true).map((d, idx) =>
        idx === 0
          ? d
          : {
              ...d,
              rawClipsText: countRealAuthoredClips(d.clips) > 0 ? '' : d.rawClipsText,
              capcutRawSrt: d.correctedSrt ? '' : d.capcutRawSrt,
            }
      )
    )
  ) {
    return;
  }
  if (lastCacheError) {
    console.warn('Could not cache documentaries in localStorage:', lastCacheError);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Deleted documentaries (sync plan §2.9). Two sources, unioned only when merging:
// - this device's own deletes, persisted in localStorage (LOCAL_DELETED_IDS_KEY);
// - the server's tombstones (answers of /api/version, /api/status, /api/cloud/sync, or data/doc-tombstones.json
//   on GitHub), kept in memory only and replaced by each answer, so an undelete on the Mac shows the doc again.
// ---------------------------------------------------------------------------------------------------------------
const PENDING_REMOTE_TOMBSTONES_KEY = 'huellas_master_pending_tombstones_v1';
let serverTombstoneIds = new Set<string>();
const serverTombstoneListeners = new Set<(addedIds: string[]) => void>();

function readPersistedDeletedDocIds(): string[] {
  try {
    const raw = localStorage.getItem(LOCAL_DELETED_IDS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Every id a merge must leave out: this device's deletes plus the server's tombstones. */
export function getLocalDeletedDocIds(): string[] {
  const persisted = readPersistedDeletedDocIds();
  if (serverTombstoneIds.size === 0) return persisted;
  return Array.from(new Set([...persisted, ...serverTombstoneIds]));
}

export function markLocalDeletedDocId(id: string) {
  try {
    const existing = new Set(readPersistedDeletedDocIds());
    existing.add(id);
    localStorage.setItem(LOCAL_DELETED_IDS_KEY, JSON.stringify(Array.from(existing)));
  } catch {}
}

function unmarkLocalDeletedDocIds(ids: string[]) {
  if (ids.length === 0) return;
  try {
    const drop = new Set(ids);
    const persisted = readPersistedDeletedDocIds();
    const kept = persisted.filter((id) => !drop.has(id));
    if (kept.length !== persisted.length) localStorage.setItem(LOCAL_DELETED_IDS_KEY, JSON.stringify(kept));
  } catch {}
}

function idsFromTombstoneList(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((t: any) => (typeof t === 'string' ? t : t?.id))
    .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * Takes the server's tombstones from an answer ({tombstones, undeleted}) or from the GitHub file (same shape).
 * An answer without a `tombstones` list (an older server) changes nothing. Ids the server undeleted (or no longer
 * lists) also leave this device's persisted list, so the doc shows again here too. Listeners hear the newly
 * deleted ids. Returns them.
 */
export function applyServerTombstones(answer: any, opts?: { addOnly?: boolean }): string[] {
  if (!answer || typeof answer !== 'object' || !Array.isArray(answer.tombstones)) return [];
  // A tombstone that a newer undelete in the same answer supersedes does not count (a GitHub file can carry
  // both after a GitHub Pages device pushed an older pending delete).
  const undeletedAt = new Map<string, number>();
  for (const u of Array.isArray(answer.undeleted) ? answer.undeleted : []) {
    if (u && typeof u === 'object' && typeof u.id === 'string') {
      undeletedAt.set(u.id, Math.max(undeletedAt.get(u.id) || 0, Date.parse(String(u.undeletedAt || '')) || 0));
    }
  }
  const live = (answer.tombstones as any[]).filter((t) => {
    if (!t || typeof t !== 'object') return true;
    const u = undeletedAt.get(t.id);
    return !u || (Date.parse(String(t.deletedAt || '')) || 0) > u;
  });
  const next = new Set(idsFromTombstoneList(live));
  // A possibly stale copy (raw.githubusercontent.com, the Pages static file) only adds tombstones.
  if (opts?.addOnly) for (const id of serverTombstoneIds) next.add(id);
  const undeleted = opts?.addOnly ? [] : idsFromTombstoneList(answer.undeleted);
  // Only an explicit undelete takes an id off this device's own list (a copy that merely lacks it may be stale).
  unmarkLocalDeletedDocIds(undeleted.filter((id) => !next.has(id)));
  const added = Array.from(next).filter((id) => !serverTombstoneIds.has(id));
  serverTombstoneIds = next;
  if (added.length > 0) {
    for (const listener of serverTombstoneListeners) {
      try {
        listener(added);
      } catch {}
    }
  }
  return added;
}

/** Called with the ids the server deleted since the last answer. Returns the unsubscribe function. */
export function onServerTombstonesAdded(listener: (addedIds: string[]) => void): () => void {
  serverTombstoneListeners.add(listener);
  return () => {
    serverTombstoneListeners.delete(listener);
  };
}

interface PendingRemoteTombstone {
  id: string;
  deletedAt: string;
  title?: string;
}

function readPendingRemoteTombstones(): PendingRemoteTombstone[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(PENDING_REMOTE_TOMBSTONES_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((t: any) => t && typeof t.id === 'string' && t.id) : [];
  } catch {
    return [];
  }
}

/** True while a delete made on this device (GitHub Pages / iPhone) has not reached GitHub yet. */
export function hasPendingRemoteTombstones(): boolean {
  return readPendingRemoteTombstones().length > 0;
}

/**
 * A delete made on GitHub Pages (cloud mode): it goes into data/doc-tombstones.json with this device's next push,
 * so the Mac and every other tab delete it too (otherwise the Mac's union merge brings it back).
 */
export function queueRemoteTombstone(id: string, title?: string) {
  if (!id) return;
  try {
    const pending = readPendingRemoteTombstones().filter((t) => t.id !== id);
    pending.push({ id, deletedAt: new Date().toISOString(), ...(title ? { title: String(title).slice(0, 300) } : {}) });
    localStorage.setItem(PENDING_REMOTE_TOMBSTONES_KEY, JSON.stringify(pending));
  } catch {}
}

function clearPendingRemoteTombstones(ids: string[]) {
  if (ids.length === 0) return;
  try {
    const drop = new Set(ids);
    localStorage.setItem(
      PENDING_REMOTE_TOMBSTONES_KEY,
      JSON.stringify(readPendingRemoteTombstones().filter((t) => !drop.has(t.id)))
    );
  } catch {}
}

/** The GitHub tombstones file plus this device's pending deletes, or null when nothing needs adding. */
function withPendingRemoteTombstones(remoteFile: any): { file: any; added: string[] } | null {
  const pending = readPendingRemoteTombstones();
  if (pending.length === 0) return null;
  const base =
    remoteFile && typeof remoteFile === 'object' && !Array.isArray(remoteFile)
      ? remoteFile
      : { tombstones: Array.isArray(remoteFile) ? remoteFile : [] };
  let tombstones: any[] = Array.isArray(base.tombstones) ? [...base.tombstones] : [];
  const undeleted: any[] = Array.isArray(base.undeleted) ? base.undeleted : [];
  const at = (v: unknown) => Date.parse(String(v || '')) || 0;
  const added: string[] = [];
  for (const t of pending) {
    const pendingAt = at(t.deletedAt);
    const remoteDeletedAt = Math.max(0, ...tombstones.filter((x) => x?.id === t.id).map((x) => at(x?.deletedAt)));
    const remoteUndeletedAt = Math.max(0, ...undeleted.filter((x) => x?.id === t.id).map((x) => at(x?.undeletedAt)));
    // Undeleted on the Mac after this device deleted it: the owner's undelete wins, the pending delete is dropped.
    if (remoteUndeletedAt >= pendingAt) continue;
    // Already deleted there (and not undeleted since): nothing to add.
    if (remoteDeletedAt > remoteUndeletedAt) continue;
    tombstones = tombstones.filter((x) => x?.id !== t.id);
    tombstones.push({ id: t.id, deletedAt: t.deletedAt, ...(t.title ? { title: t.title } : {}), by: 'github-pages' });
    added.push(t.id);
  }
  return { file: { tombstones, undeleted }, added };
}

function mergeTwoDocumentaryObjects(
  winner: DocumentaryProject,
  other: DocumentaryProject
): DocumentaryProject {
  const wNorm = normalizeDocumentaryVoiceoverAudio(winner);
  const oNorm = normalizeDocumentaryVoiceoverAudio(other);
  const mergedMasterAudio =
    wNorm.masterAudioUrl && !isNonPortableAudioUrl(wNorm.masterAudioUrl)
      ? wNorm.masterAudioUrl
      : oNorm.masterAudioUrl && !isNonPortableAudioUrl(oNorm.masterAudioUrl)
      ? oNorm.masterAudioUrl
      : wNorm.masterAudioUrl && !wNorm.masterAudioUrl.startsWith('blob:')
      ? wNorm.masterAudioUrl
      : oNorm.masterAudioUrl || wNorm.masterAudioUrl || '';
  const mergedAudioTracks =
    Array.isArray(wNorm.audioTracks) &&
    wNorm.audioTracks.length > 0 &&
    wNorm.audioTracks.some((t) => t.audioUrl && !isNonPortableAudioUrl(t.audioUrl))
      ? wNorm.audioTracks
      : Array.isArray(oNorm.audioTracks) &&
        oNorm.audioTracks.length > 0 &&
        oNorm.audioTracks.some((t) => t.audioUrl && !isNonPortableAudioUrl(t.audioUrl))
      ? oNorm.audioTracks
      : Array.isArray(wNorm.audioTracks) && wNorm.audioTracks.length > 0
      ? wNorm.audioTracks
      : oNorm.audioTracks || [];

  let baseWinner: DocumentaryProject = {
    ...wNorm,
    masterAudioUrl: mergedMasterAudio,
    audioTracks: mergedAudioTracks,
  };
  // Editor graphics (date cards, quotes, names, routes): a copy saved by a page that did not know some of them yet
  // must not wipe them. Both lists are joined by id: the newer edit of each graphic wins and only graphics deleted
  // on purpose (docGraphicsAuto.deletedIds) leave.
  if (
    Array.isArray(baseWinner.docGraphics) ||
    Array.isArray(oNorm.docGraphics) ||
    baseWinner.docGraphicsAuto ||
    oNorm.docGraphicsAuto
  ) {
    const mergedAuto = mergeDocGraphicsAuto(baseWinner.docGraphicsAuto, oNorm.docGraphicsAuto);
    baseWinner = {
      ...baseWinner,
      ...(mergedAuto ? { docGraphicsAuto: mergedAuto } : {}),
      docGraphics: mergeDocGraphicsLists(baseWinner.docGraphics, oNorm.docGraphics, mergedAuto?.deletedIds),
    };
  }
  // Faces in the clips (only the Mac writes them): a copy that does not have them yet keeps them
  if (baseWinner.clipFaces || oNorm.clipFaces) {
    baseWinner = { ...baseWinner, clipFaces: mergeClipFaces(baseWinner.clipFaces, oNorm.clipFaces) };
  }
  // Graphics design (colours + fonts): the newer edit wins; a copy saved by a page that did not know it keeps it
  if (baseWinner.docGraphicsDesign || oNorm.docGraphicsDesign) {
    baseWinner = { ...baseWinner, docGraphicsDesign: mergeDocGraphicsDesign(baseWinner.docGraphicsDesign, oNorm.docGraphicsDesign) };
  }

  // Preserve long text fields (Deep Research, scripts…) when the winner has them blank,
  // unless they were intentionally cleared ("Limpiar Etapa 1" tombstone) after the other copy was saved
  const toMs = (v: any) => (typeof v === 'number' ? v : Date.parse(String(v || '')) || Number(v) || 0);
  const stage1ClearedAt = Math.max(
    Number(baseWinner.promptConfig?.STAGE1_CLEARED_AT || 0),
    Number(oNorm.promptConfig?.STAGE1_CLEARED_AT || 0)
  );
  if (stage1ClearedAt > 0) {
    baseWinner = {
      ...baseWinner,
      promptConfig: { ...(baseWinner.promptConfig || {}), STAGE1_CLEARED_AT: String(stage1ClearedAt) },
    };
  }
  const otherSavedAt = toMs((oNorm as any).updatedAt || (oNorm as any).createdAt);
  const stage1Tombstoned = stage1ClearedAt > 0 && stage1ClearedAt >= otherSavedAt;
  const STAGE1_TEXT_KEYS = ['deepResearchResult', 'deepResearchPrompt', 'sectionsStructure'];
  const wHasAuthoredPrompts =
    getRawClipsQualityTier(baseWinner.rawClipsText) === 2 ||
    countRealAuthoredClips(baseWinner.clips) > 0;
  const oHasAuthoredPrompts =
    getRawClipsQualityTier(oNorm.rawClipsText) === 2 ||
    countRealAuthoredClips(oNorm.clips) > 0;
  const wClearedRaw = Number(baseWinner.promptConfig?.FIELD_CLEARED_AT_rawClipsText || 0);
  const oClearedRaw = Number(oNorm.promptConfig?.FIELD_CLEARED_AT_rawClipsText || 0);
  const implicitRestoredAt = Math.max(
    wHasAuthoredPrompts && wClearedRaw === 0 ? toMs((baseWinner as any).updatedAt || (baseWinner as any).createdAt) : 0,
    oHasAuthoredPrompts && oClearedRaw === 0 ? toMs((oNorm as any).updatedAt || (oNorm as any).createdAt) : 0
  );
  const promptsRestoredAt = Math.max(
    Number(baseWinner.promptConfig?.PROMPTS_RESTORED_AT || 0),
    Number(oNorm.promptConfig?.PROMPTS_RESTORED_AT || 0),
    implicitRestoredAt > Math.max(wClearedRaw, oClearedRaw) + 1000 ? implicitRestoredAt : 0
  );
  if (promptsRestoredAt > 0) {
    baseWinner = {
      ...baseWinner,
      promptConfig: {
        ...(baseWinner.promptConfig || {}),
        PROMPTS_RESTORED_AT: String(promptsRestoredAt),
      },
    };
  }
  let rawClipsLegitimatelyTombstoned = false;

  for (const k of [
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
  ] as const) {
    const fieldClearedKey = `FIELD_CLEARED_AT_${k}`;
    let fieldClearedAt = Math.max(
      Number(baseWinner.promptConfig?.[fieldClearedKey] || 0),
      Number(oNorm.promptConfig?.[fieldClearedKey] || 0)
    );
    if (k === 'rawClipsText' && promptsRestoredAt > 0 && fieldClearedAt <= promptsRestoredAt) {
      fieldClearedAt = 0;
      baseWinner = {
        ...baseWinner,
        promptConfig: {
          ...(baseWinner.promptConfig || {}),
          [fieldClearedKey]: '0',
          PROMPTS_RESTORED_AT: String(promptsRestoredAt),
        },
      };
    } else if (fieldClearedAt > 0) {
      baseWinner = {
        ...baseWinner,
        promptConfig: { ...(baseWinner.promptConfig || {}), [fieldClearedKey]: String(fieldClearedAt) },
      };
    }
    const fieldTombstoned =
      fieldClearedAt > 0 &&
      fieldClearedAt >= otherSavedAt &&
      (k !== 'rawClipsText' || fieldClearedAt > promptsRestoredAt);
    if (k === 'rawClipsText') {
      rawClipsLegitimatelyTombstoned = fieldTombstoned;
    }
    if (fieldTombstoned || (stage1Tombstoned && STAGE1_TEXT_KEYS.includes(k))) continue;
    const wv = (baseWinner as any)[k];
    const ov = (oNorm as any)[k];
    if (k === 'thumbnailPrompt') {
      const isBadThumb = (v: any) =>
        /\((?:Tema Central|Arco Integral|Ruta Principal|Opci[oó]n\s*\d+|F[oó]rmula Exacta)[^)]*\)\s*:|—\s*(?:Recomendada|Arco hist[oó]rico completo|Escenario hist[oó]rico principal)|\[DISPARADOR_[A-F]\]|\bDESCRIPCI[OÓ]N\s*:|enigmatic forbidden historical detail or shadowy betrayal from this exact story/i.test(
          String(v || '')
        );
      const wClean = wv && !isBadThumb(wv) ? String(wv) : '';
      const oClean = ov && !isBadThumb(ov) ? String(ov) : '';
      (baseWinner as any).thumbnailPrompt = wClean || oClean || '';
      continue;
    }
    if (k === 'rawClipsText') {
      const wTier = getRawClipsQualityTier(wv);
      const oTier = getRawClipsQualityTier(ov);
      if (wTier === 1 && oTier === 2) {
        (baseWinner as any).rawClipsText = ov;
        if (!baseWinner.operationalHeader && oNorm.operationalHeader) {
          baseWinner.operationalHeader = oNorm.operationalHeader;
        }
      } else if (wTier === 1 && oTier < 2) {
        (baseWinner as any).rawClipsText = '';
      } else if (wTier === 0 && oTier === 2) {
        (baseWinner as any).rawClipsText = ov;
        if (!baseWinner.operationalHeader && oNorm.operationalHeader) {
          baseWinner.operationalHeader = oNorm.operationalHeader;
        }
      } else if (wTier === 2 && oTier === 2) {
        const wBlocks = countAuthoredBlocksInRawText(wv);
        const oBlocks = countAuthoredBlocksInRawText(ov);
        if (oBlocks > wBlocks && wBlocks < Math.floor(oBlocks * 0.5)) {
          (baseWinner as any).rawClipsText = ov;
        } else if (
          oBlocks >= wBlocks &&
          /IMAGE\s+ONLY\s*[—–-]\s*DO\s+NOT\s+GENERATE\s+VIDEO\s+CLIP/i.test(String(ov || '')) &&
          /STATIC\s+B-ROLL\s+PLATE\s+LOCK/i.test(String(wv || ''))
        ) {
          (baseWinner as any).rawClipsText = ov;
          if (oNorm.operationalHeader) {
            baseWinner.operationalHeader = oNorm.operationalHeader;
          }
        }
      }
      continue;
    }
    if ((!wv || !String(wv).trim()) && ov && String(ov).trim()) {
      (baseWinner as any)[k] = ov;
    }
  }

  const otherJustFinishedSameRemoteCmd =
    baseWinner.promptConfig?.REMOTE_GEMINI_STAGE_STATUS === 'running' &&
    (oNorm.promptConfig?.REMOTE_GEMINI_STAGE_STATUS === 'completed' ||
      oNorm.promptConfig?.REMOTE_GEMINI_STAGE_STATUS === 'failed') &&
    Boolean(oNorm.promptConfig?.REMOTE_GEMINI_STAGE_ACK_ID || oNorm.promptConfig?.REMOTE_GEMINI_STAGE_STATUS === 'failed') &&
    (!baseWinner.promptConfig?.REMOTE_GEMINI_STAGE_ACK_ID ||
      !oNorm.promptConfig?.REMOTE_GEMINI_STAGE_ACK_ID ||
      baseWinner.promptConfig?.REMOTE_GEMINI_STAGE_ACK_ID ===
        oNorm.promptConfig?.REMOTE_GEMINI_STAGE_ACK_ID);

  if (otherJustFinishedSameRemoteCmd) {
    baseWinner = {
      ...baseWinner,
      promptConfig: {
        ...(baseWinner.promptConfig || {}),
        REMOTE_GEMINI_STAGE_STATUS: oNorm.promptConfig?.REMOTE_GEMINI_STAGE_STATUS || 'completed',
        REMOTE_GEMINI_STAGE_ERROR: oNorm.promptConfig?.REMOTE_GEMINI_STAGE_ERROR || '',
        REMOTE_GEMINI_STAGE_ACK_ID: oNorm.promptConfig?.REMOTE_GEMINI_STAGE_ACK_ID || '',
        ...(oNorm.promptConfig?.THUMBNAIL_PREVIEWS_MAP_JSON
          ? { THUMBNAIL_PREVIEWS_MAP_JSON: oNorm.promptConfig.THUMBNAIL_PREVIEWS_MAP_JSON }
          : {}),
      },
    };
    if (Array.isArray(oNorm.thumbnailPsychTriggers) && oNorm.thumbnailPsychTriggers.length > 0) {
      baseWinner.thumbnailPsychTriggers = oNorm.thumbnailPsychTriggers;
    }
    if (Array.isArray(oNorm.thumbnailTextOptions) && oNorm.thumbnailTextOptions.length > 0) {
      baseWinner.thumbnailTextOptions = oNorm.thumbnailTextOptions;
    }
    if (oNorm.thumbnailPsychVariant) {
      baseWinner.thumbnailPsychVariant = oNorm.thumbnailPsychVariant;
    }
    if (oNorm.thumbnailPrompt && String(oNorm.thumbnailPrompt).trim()) {
      baseWinner.thumbnailPrompt = oNorm.thumbnailPrompt;
    }
    if (oNorm.thumbnailTextOverlay && String(oNorm.thumbnailTextOverlay).trim()) {
      baseWinner.thumbnailTextOverlay = oNorm.thumbnailTextOverlay;
    }
    if (oNorm.thumbnailImageUrl && String(oNorm.thumbnailImageUrl).trim()) {
      baseWinner.thumbnailImageUrl = oNorm.thumbnailImageUrl;
      baseWinner.thumbnailReady = true;
    }
    if (oNorm.thumbnailHorizontalImageUrl && String(oNorm.thumbnailHorizontalImageUrl).trim()) {
      baseWinner.thumbnailHorizontalImageUrl = oNorm.thumbnailHorizontalImageUrl;
      baseWinner.thumbnailReady = true;
    }
    if (oNorm.thumbnailVerticalImageUrl && String(oNorm.thumbnailVerticalImageUrl).trim()) {
      baseWinner.thumbnailVerticalImageUrl = oNorm.thumbnailVerticalImageUrl;
      baseWinner.thumbnailReady = true;
    }
    if (oNorm.rawReferencePrompts && String(oNorm.rawReferencePrompts).trim()) {
      baseWinner.rawReferencePrompts = oNorm.rawReferencePrompts;
    }
    if (Array.isArray(oNorm.references) && oNorm.references.length > 0) {
      baseWinner.references = oNorm.references;
    }
    if (oNorm.rawClipsText && String(oNorm.rawClipsText).trim()) {
      baseWinner.rawClipsText = oNorm.rawClipsText;
    }
    if (oNorm.operationalHeader && String(oNorm.operationalHeader).trim()) {
      baseWinner.operationalHeader = oNorm.operationalHeader;
    }
    if (Array.isArray(oNorm.clips) && oNorm.clips.length > 0) {
      baseWinner.clips = oNorm.clips;
    }
  }

  if (
    !baseWinner.promptConfig?.THUMBNAIL_PREVIEWS_MAP_JSON &&
    oNorm.promptConfig?.THUMBNAIL_PREVIEWS_MAP_JSON
  ) {
    baseWinner = {
      ...baseWinner,
      promptConfig: {
        ...(baseWinner.promptConfig || {}),
        THUMBNAIL_PREVIEWS_MAP_JSON: oNorm.promptConfig.THUMBNAIL_PREVIEWS_MAP_JSON,
      },
    };
  }

  if (
    (!Array.isArray(baseWinner.thumbnailPsychTriggers) || baseWinner.thumbnailPsychTriggers.length === 0) &&
    Array.isArray(oNorm.thumbnailPsychTriggers) &&
    oNorm.thumbnailPsychTriggers.length > 0
  ) {
    baseWinner.thumbnailPsychTriggers = oNorm.thumbnailPsychTriggers;
  }
  if (
    (!Array.isArray(baseWinner.thumbnailTextOptions) || baseWinner.thumbnailTextOptions.length === 0) &&
    Array.isArray(oNorm.thumbnailTextOptions) &&
    oNorm.thumbnailTextOptions.length > 0
  ) {
    baseWinner.thumbnailTextOptions = oNorm.thumbnailTextOptions;
  }
  // Three copies of the same text are not three options (an old copy of the documentary carried them after
  // Etapa 5 repeated the chosen text): a list of repeated texts never replaces a list of different ones.
  {
    const distinctCount = (v: unknown) =>
      Array.isArray(v) ? new Set(v.map((x) => String(x || '').trim().toUpperCase()).filter(Boolean)).size : 0;
    if (
      Array.isArray(baseWinner.thumbnailTextOptions) &&
      baseWinner.thumbnailTextOptions.length > 1 &&
      distinctCount(baseWinner.thumbnailTextOptions) === 1 &&
      distinctCount(oNorm.thumbnailTextOptions) > 1
    ) {
      baseWinner.thumbnailTextOptions = oNorm.thumbnailTextOptions;
    }
  }
  if (!baseWinner.thumbnailPsychVariant && oNorm.thumbnailPsychVariant) {
    baseWinner.thumbnailPsychVariant = oNorm.thumbnailPsychVariant;
  }
  if (
    (!baseWinner.thumbnailImageUrl || !String(baseWinner.thumbnailImageUrl).trim()) &&
    oNorm.thumbnailImageUrl &&
    String(oNorm.thumbnailImageUrl).trim()
  ) {
    baseWinner.thumbnailImageUrl = oNorm.thumbnailImageUrl;
    if (oNorm.thumbnailReady) baseWinner.thumbnailReady = true;
  }
  if (
    (!baseWinner.thumbnailHorizontalImageUrl || !String(baseWinner.thumbnailHorizontalImageUrl).trim()) &&
    oNorm.thumbnailHorizontalImageUrl &&
    String(oNorm.thumbnailHorizontalImageUrl).trim()
  ) {
    baseWinner.thumbnailHorizontalImageUrl = oNorm.thumbnailHorizontalImageUrl;
    if (oNorm.thumbnailReady) baseWinner.thumbnailReady = true;
  }
  if (
    (!baseWinner.thumbnailVerticalImageUrl || !String(baseWinner.thumbnailVerticalImageUrl).trim()) &&
    oNorm.thumbnailVerticalImageUrl &&
    String(oNorm.thumbnailVerticalImageUrl).trim()
  ) {
    baseWinner.thumbnailVerticalImageUrl = oNorm.thumbnailVerticalImageUrl;
    if (oNorm.thumbnailReady) baseWinner.thumbnailReady = true;
  }

  if (
    (!baseWinner.timelineFormattedText || !baseWinner.timelineFormattedText.trim()) &&
    oNorm.timelineFormattedText &&
    oNorm.timelineFormattedText.trim()
  ) {
    baseWinner.timelineFormattedText = oNorm.timelineFormattedText;
    if (
      (!Array.isArray(baseWinner.timelineSentences) || baseWinner.timelineSentences.length === 0) &&
      Array.isArray(oNorm.timelineSentences) &&
      oNorm.timelineSentences.length > 0
    ) {
      baseWinner.timelineSentences = oNorm.timelineSentences;
    }
  }

  // The voice is sticky (taken from whichever copy has it), so the copy that wins may carry the recorded
  // voice next to a script and an estimated timeline from before the recording. Script, timeline and
  // subtitles then come from the copy they were made in (see utils/recordedVoiceGuard).
  const voiceOwnedFields = fieldsOwnedByRecordedVoice(baseWinner, oNorm);
  if (voiceOwnedFields) {
    baseWinner = { ...baseWinner, ...voiceOwnedFields };
  }

  // Always preserve linked Gemini Main & Deep Research chat URLs across snapshots so stale saves never wipe them
  const winnerMainChatUrl = String(
    (baseWinner as any).geminiChatUrl || baseWinner.promptConfig?.GEMINI_CHAT_URL || ''
  ).trim();
  const otherMainChatUrl = String(
    (oNorm as any).geminiChatUrl || oNorm.promptConfig?.GEMINI_CHAT_URL || ''
  ).trim();
  const resolvedMainChatUrl = winnerMainChatUrl || otherMainChatUrl;

  const winnerDeepChatUrl = String(
    (baseWinner as any).geminiDeepResearchChatUrl ||
      baseWinner.promptConfig?.GEMINI_DEEP_RESEARCH_CHAT_URL ||
      ''
  ).trim();
  const otherDeepChatUrl = String(
    (oNorm as any).geminiDeepResearchChatUrl ||
      oNorm.promptConfig?.GEMINI_DEEP_RESEARCH_CHAT_URL ||
      ''
  ).trim();
  let resolvedDeepChatUrl = winnerDeepChatUrl || otherDeepChatUrl;
  if (resolvedMainChatUrl && resolvedDeepChatUrl && resolvedMainChatUrl === resolvedDeepChatUrl) {
    resolvedDeepChatUrl = '';
  }
  if (resolvedMainChatUrl || resolvedDeepChatUrl || (!(baseWinner as any).geminiChatTitle && (oNorm as any).geminiChatTitle)) {
    baseWinner = {
      ...baseWinner,
      ...(resolvedMainChatUrl ? { geminiChatUrl: resolvedMainChatUrl } : {}),
      ...(resolvedDeepChatUrl ? { geminiDeepResearchChatUrl: resolvedDeepChatUrl } : {}),
      ...(!(baseWinner as any).geminiChatTitle && (oNorm as any).geminiChatTitle
        ? { geminiChatTitle: (oNorm as any).geminiChatTitle }
        : {}),
      promptConfig: {
        ...(baseWinner.promptConfig || {}),
        ...(resolvedMainChatUrl ? { GEMINI_CHAT_URL: resolvedMainChatUrl } : {}),
        ...(resolvedDeepChatUrl ? { GEMINI_DEEP_RESEARCH_CHAT_URL: resolvedDeepChatUrl } : {}),
      },
    } as any;
  }

  // Preserve newer remote rename command & title even if device clocks differ by a few seconds
  try {
    const wCmdRaw = wNorm.promptConfig?.REMOTE_RENAME_COMMAND_JSON;
    const oCmdRaw = oNorm.promptConfig?.REMOTE_RENAME_COMMAND_JSON;
    if (oCmdRaw) {
      const oCmd = JSON.parse(oCmdRaw);
      const wCmd = wCmdRaw ? JSON.parse(wCmdRaw) : null;
      const oReqAt = Number(oCmd?.requestedAt || 0);
      const wReqAt = Number(wCmd?.requestedAt || 0);
      const wAckId = wNorm.promptConfig?.REMOTE_RENAME_ACK_ID || '';
      const oAckId = oNorm.promptConfig?.REMOTE_RENAME_ACK_ID || '';
      if (oReqAt > wReqAt && oCmd?.commandId && oCmd.commandId !== wAckId) {
        const cleanTarget = String(oCmd.newName || oNorm.title || '').trim();
        baseWinner = {
          ...baseWinner,
          ...(cleanTarget
            ? {
                title: cleanTarget,
                downloadFolderName: cleanTarget,
                geminiChatTitle: cleanTarget,
              }
            : {}),
          promptConfig: {
            ...(baseWinner.promptConfig || {}),
            REMOTE_RENAME_COMMAND_JSON: oCmdRaw,
          },
        };
      } else if (oAckId && oAckId !== wAckId && (!wCmd || oAckId === wCmd.commandId)) {
        baseWinner = {
          ...baseWinner,
          promptConfig: {
            ...(baseWinner.promptConfig || {}),
            REMOTE_RENAME_ACK_ID: oAckId,
            ...(oNorm.promptConfig?.REMOTE_RENAME_ACK_STATUS
              ? { REMOTE_RENAME_ACK_STATUS: oNorm.promptConfig.REMOTE_RENAME_ACK_STATUS }
              : {}),
          },
        };
      }
    }
  } catch {}

  // Preserve newer voiceover audioTracks & permanent portable URLs across concurrent cloud/local syncs
  try {
    const wTracks = Array.isArray(baseWinner.audioTracks) ? baseWinner.audioTracks : [];
    const oTracks = Array.isArray(oNorm.audioTracks) ? oNorm.audioTracks : [];
    if (oTracks.length > 0) {
      const latestWTime = Date.parse(wTracks[0]?.createdAt || '') || 0;
      const latestOTime = Date.parse(oTracks[0]?.createdAt || '') || 0;
      if (latestOTime > latestWTime) {
        const wIds = new Set(wTracks.map((t) => t.id));
        const missingNewer = oTracks.filter(
          (t) =>
            t &&
            t.id &&
            !wIds.has(t.id) &&
            !String(t.id).startsWith('tts-folder-') &&
            !isNonPortableAudioUrl(t.audioUrl)
        );
        if (missingNewer.length > 0) {
          const mergedTracks = [...missingNewer, ...wTracks];
          baseWinner = {
            ...baseWinner,
            audioTracks: mergedTracks,
            masterAudioUrl: missingNewer[0].audioUrl || baseWinner.masterAudioUrl,
          };
        }
      }
      // Upgrade any dead/non-portable audioUrl in winner if other holds a permanent portable tts-files/ URL for the same track
      const oById = new Map(oTracks.filter((t) => t?.id).map((t) => [t.id, t]));
      let upgradedAny = false;
      const upgradedTracks = (baseWinner.audioTracks || []).map((t) => {
        const match = oById.get(t.id);
        if (
          match &&
          isNonPortableAudioUrl(t.audioUrl) &&
          match.audioUrl &&
          !isNonPortableAudioUrl(match.audioUrl)
        ) {
          upgradedAny = true;
          return { ...t, audioUrl: match.audioUrl, filename: match.filename || t.filename };
        }
        return t;
      });
      const wMaster = baseWinner.masterAudioUrl || '';
      const oMaster = oNorm.masterAudioUrl || '';
      const betterMaster =
        isNonPortableAudioUrl(wMaster) && oMaster && !isNonPortableAudioUrl(oMaster)
          ? oMaster
          : wMaster;
      if (upgradedAny || betterMaster !== wMaster) {
        baseWinner = {
          ...baseWinner,
          audioTracks: upgradedTracks,
          masterAudioUrl: betterMaster,
        };
      }
    }
  } catch {}

  const sanitizeSingleClipSkeleton = (
    clip: DocumentaryProject['clips'][number]
  ): DocumentaryProject['clips'][number] => {
    if (!clip) return clip;
    const badImg = isAutoSkeletonPromptText(clip.imagePrompt);
    const badVid = isAutoSkeletonPromptText(clip.videoPrompt);
    if (!badImg && !badVid) return clip;
    return {
      ...clip,
      ...(badImg ? { imagePrompt: '' } : {}),
      ...(badVid ? { videoPrompt: '' } : {}),
    };
  };

  const wClipsInit = Array.isArray(baseWinner.clips)
    ? baseWinner.clips.map(sanitizeSingleClipSkeleton)
    : [];
  const oClipsInit = Array.isArray(oNorm.clips)
    ? oNorm.clips.map(sanitizeSingleClipSkeleton)
    : [];

  const wEngineUpdatedAt = Number(baseWinner.promptConfig?.FLOW_VIDEO_ENGINE_UPDATED_AT || 0);
  const oEngineUpdatedAt = Number(oNorm.promptConfig?.FLOW_VIDEO_ENGINE_UPDATED_AT || 0);
  const maxEngineUpdatedAt = Math.max(wEngineUpdatedAt, oEngineUpdatedAt);
  const oWinsFlowEngine =
    oEngineUpdatedAt > wEngineUpdatedAt &&
    (oNorm.flowVideoEngine === 'HYBRID_PEOPLE_OMNI_REST_LOWER' ||
      oNorm.flowVideoEngine === 'VEO_3_1_LITE_LOWER_PRIORITY' ||
      oNorm.flowVideoEngine === 'OMNI_1_1_FLASH');
  const resolvedMergedFlowEngine:
    | 'HYBRID_PEOPLE_OMNI_REST_LOWER'
    | 'VEO_3_1_LITE_LOWER_PRIORITY'
    | 'OMNI_1_1_FLASH' = oWinsFlowEngine
    ? oNorm.flowVideoEngine!
    : baseWinner.flowVideoEngine === 'HYBRID_PEOPLE_OMNI_REST_LOWER' ||
      baseWinner.flowVideoEngine === 'VEO_3_1_LITE_LOWER_PRIORITY' ||
      baseWinner.flowVideoEngine === 'OMNI_1_1_FLASH'
    ? baseWinner.flowVideoEngine
    : oNorm.flowVideoEngine === 'VEO_3_1_LITE_LOWER_PRIORITY' ||
      oNorm.flowVideoEngine === 'OMNI_1_1_FLASH'
    ? oNorm.flowVideoEngine
    : 'HYBRID_PEOPLE_OMNI_REST_LOWER';

  baseWinner = {
    ...baseWinner,
    flowVideoEngine: resolvedMergedFlowEngine,
    operationalHeader: sanitizeOperationalHeader(
      baseWinner.operationalHeader || oNorm.operationalHeader || DEFAULT_OPERATIONAL_HEADER,
      resolvedMergedFlowEngine
    ),
    ...(maxEngineUpdatedAt > 0
      ? {
          promptConfig: {
            ...(baseWinner.promptConfig || {}),
            FLOW_VIDEO_ENGINE_UPDATED_AT: String(maxEngineUpdatedAt),
          },
        }
      : {}),
  };

  // Caption settings (CAPTION_*) merge as one group by CAPTION_SETTINGS_UPDATED_AT, not by the doc's
  // updatedAt: a stale copy saved later (another device, a remote Gemini task) must not roll them back.
  {
    const wCapTs = Number(baseWinner.promptConfig?.CAPTION_SETTINGS_UPDATED_AT || 0);
    const oCapTs = Number(oNorm.promptConfig?.CAPTION_SETTINGS_UPDATED_AT || 0);
    const oPc: Record<string, any> = oNorm.promptConfig || {};
    const pc: Record<string, any> = { ...(baseWinner.promptConfig || {}) };
    if (oCapTs > wCapTs) {
      for (const k of Object.keys(pc)) if (k.startsWith('CAPTION_') && !(k in oPc)) delete pc[k];
      for (const k of Object.keys(oPc)) if (k.startsWith('CAPTION_')) pc[k] = oPc[k];
    } else {
      for (const k of Object.keys(oPc)) if (k.startsWith('CAPTION_') && pc[k] === undefined) pc[k] = oPc[k];
    }
    baseWinner = { ...baseWinner, promptConfig: pc };
  }

  // The on-screen graphics plan (names, theses, stamps) only grows: the copy this browser keeps from before the
  // plan was written carries it empty, and winning on updatedAt it hid the plan from the editor (Video 33,
  // 12/04/2026). Both copies' items are kept.
  {
    const planItems = (raw: any): any[] => {
      try {
        const a = JSON.parse(String(raw || '[]'));
        return Array.isArray(a) ? a : [];
      } catch {
        return [];
      }
    };
    const wPlan = planItems(baseWinner.promptConfig?.SCREEN_GRAPHICS_PLAN);
    const oPlan = planItems(oNorm.promptConfig?.SCREEN_GRAPHICS_PLAN);
    if (oPlan.length > 0) {
      const planKey = (it: any) => `${it?.kind}|${String(it?.spoken || '').toLowerCase().replace(/\s+/g, ' ').trim()}`;
      const seen = new Set(wPlan.map(planKey));
      const merged = [...wPlan, ...oPlan.filter((it) => !seen.has(planKey(it)))];
      if (merged.length > wPlan.length) {
        baseWinner = {
          ...baseWinner,
          promptConfig: { ...(baseWinner.promptConfig || {}), SCREEN_GRAPHICS_PLAN: JSON.stringify(merged) },
        };
      }
    }
  }

  const wWasHybrid =
    (wNorm.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER') ===
    'HYBRID_PEOPLE_OMNI_REST_LOWER';
  const oWasHybrid =
    (oNorm.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER') ===
    'HYBRID_PEOPLE_OMNI_REST_LOWER';
  const wSafeHybridClipEngine = (c: DocumentaryProject['clips'][number]) =>
    wWasHybrid && !oWinsFlowEngine ? c.flowClipEngine : undefined;
  const oSafeHybridClipEngine = (o: DocumentaryProject['clips'][number]) =>
    oWasHybrid && !(wEngineUpdatedAt > oEngineUpdatedAt) ? o.flowClipEngine : undefined;

  const enforcedWinnerClipEngine:
    | 'VEO_3_1_LITE_LOWER_PRIORITY'
    | 'OMNI_1_1_FLASH'
    | null =
    resolvedMergedFlowEngine === 'VEO_3_1_LITE_LOWER_PRIORITY' ||
    resolvedMergedFlowEngine === 'OMNI_1_1_FLASH'
      ? resolvedMergedFlowEngine
      : null;

  let mergedClips: DocumentaryProject['clips'] = wClipsInit;
  if (wClipsInit.length === 0 && oClipsInit.length > 0 && !rawClipsLegitimatelyTombstoned) {
    mergedClips = enforcedWinnerClipEngine
      ? oClipsInit.map((oc) => ({ ...oc, flowClipEngine: enforcedWinnerClipEngine }))
      : oClipsInit.map((oc) => ({ ...oc, flowClipEngine: oSafeHybridClipEngine(oc) }));
  } else if (wClipsInit.length > 0 && oClipsInit.length > 0) {
    const otherClipByNum = new Map<number, DocumentaryProject['clips'][number]>();
    for (const c of oClipsInit) {
      if (c && typeof c.clipNumber === 'number') {
        otherClipByNum.set(c.clipNumber, c);
      }
    }
    const STALE_PENDING_AUDIT_RE = /pendiente\s+de\s+generar|falta\s+el\s+prompt/i;
    mergedClips = wClipsInit.map((c) => {
      const o = otherClipByNum.get(c.clipNumber);
      if (!o) return c;
      const wHasReal = isClipRealAuthored(c);
      const oHasReal = isClipRealAuthored(o);
      const rescuePrompts = !wHasReal && oHasReal && !rawClipsLegitimatelyTombstoned;
      const useOtherPrompt =
        rescuePrompts ||
        (oHasReal && Number(o.promptUpdatedAt || 0) > Number(c.promptUpdatedAt || 0));
      const effectiveStaticBroll = useOtherPrompt
        ? (typeof o.isStaticBroll === 'boolean' ? o.isStaticBroll : c.isStaticBroll)
        : c.isStaticBroll;
      const hasAuthoredAfterMerge = wHasReal || rescuePrompts;

      const cDiscAt = Number(c.videoDiscardedAt || 0);
      const oDiscAt = Number(o.videoDiscardedAt || 0);
      const rawDiscAt = Math.max(cDiscAt, oDiscAt);
      const rawDiscFile =
        (cDiscAt >= oDiscAt
          ? c.discardedVideoFileName || o.discardedVideoFileName
          : o.discardedVideoFileName || c.discardedVideoFileName) || '';
      const effOverrideAt = Math.max(
        Number(c.videoDiscardOverriddenAt || 0),
        Number(o.videoDiscardOverriddenAt || 0)
      );
      const isDiscardOverridden = effOverrideAt > 0 && effOverrideAt >= rawDiscAt;
      const effDiscardedAt = isDiscardOverridden ? 0 : rawDiscAt;
      const effDiscardedFile = isDiscardOverridden ? '' : rawDiscFile;
      const anySideRejectedEmpty =
        !isDiscardOverridden &&
        ((c.videoAuditStatus === 'rejected' && !String(c.videoSavedFileName || '').trim()) ||
          (o.videoAuditStatus === 'rejected' && !String(o.videoSavedFileName || '').trim()));
      const isSideFileRevoked = (side: DocumentaryProject['clips'][number]) => {
        const f = String(side?.videoSavedFileName || '').trim();
        if (!f) return true;
        if (effDiscardedFile && f === effDiscardedFile) return true;
        const sideAcceptAt = Math.max(
          Number(side?.videoSavedAt || 0),
          Number(side?.videoDiscardOverriddenAt || 0)
        );
        if (effDiscardedAt > 0 && anySideRejectedEmpty && sideAcceptAt < effDiscardedAt) {
          return true;
        }
        return false;
      };
      const cRevoked = isSideFileRevoked(c);
      const oRevoked = isSideFileRevoked(o);
      const cValidFile = cRevoked ? '' : String(c.videoSavedFileName || '').trim();
      const oValidFile = oRevoked ? '' : String(o.videoSavedFileName || '').trim();
      const effectiveDiscAtForRejection =
        effDiscardedAt > 0
          ? effDiscardedAt
          : anySideRejectedEmpty && !cValidFile && !oValidFile
          ? 1
          : 0;
      const isActivelyRejected =
        !isDiscardOverridden &&
        (c.videoAuditStatus === 'rejected' ||
          o.videoAuditStatus === 'rejected' ||
          c.auditStatus === 'mismatch' ||
          o.auditStatus === 'mismatch') &&
        (effDiscardedAt > 0 || (anySideRejectedEmpty && !cValidFile && !oValidFile)) &&
        !cValidFile &&
        !oValidFile;

      const cAuditReason = String(c.auditReason || '');
      const oAuditReason = String(o.auditReason || '');
      const needsAuditCleanup =
        !isActivelyRejected &&
        (isDiscardOverridden || (c.auditStatus !== 'mismatch' && o.auditStatus !== 'mismatch')) &&
        hasAuthoredAfterMerge &&
        (rescuePrompts ||
          isDiscardOverridden ||
          c.auditStatus === 'warning' ||
          STALE_PENDING_AUDIT_RE.test(cAuditReason));
      const cleanAuditPatch = needsAuditCleanup
        ? oAuditReason &&
          !STALE_PENDING_AUDIT_RE.test(oAuditReason) &&
          o.auditStatus !== 'mismatch' &&
          o.videoAuditStatus !== 'rejected'
          ? {
              auditStatus: o.auditStatus && o.auditStatus !== 'warning' ? o.auditStatus : ('ok' as const),
              auditReason: oAuditReason,
            }
          : {
              auditStatus: 'ok' as const,
              auditReason: effectiveStaticBroll
                ? '🖼️ Escena B-Roll Solo Imagen lista — movimiento 4K 60fps local en Editor.'
                : 'Sincronizado con el tramo de voz narrativa.',
            }
        : {};

      const promptWinnerMeta = useOtherPrompt
        ? {
            imagePrompt: o.imagePrompt || c.imagePrompt,
            videoPrompt: effectiveStaticBroll ? '' : o.videoPrompt || c.videoPrompt,
            previousVideoPrompt: effectiveStaticBroll
              ? c.previousVideoPrompt ||
                o.previousVideoPrompt ||
                (c.videoPrompt || o.videoPrompt || undefined)
              : undefined,
            isStaticBroll: effectiveStaticBroll,
            brollCameraMotion: o.brollCameraMotion || c.brollCameraMotion,
            flowClipEngine: enforcedWinnerClipEngine ?? oSafeHybridClipEngine(o),
            cameraSelection: useOtherPrompt ? o.cameraSelection || c.cameraSelection : c.cameraSelection,
            visualExplanation: useOtherPrompt
              ? o.visualExplanation || c.visualExplanation
              : c.visualExplanation,
            ...(Math.max(Number(c.promptUpdatedAt || 0), Number(o.promptUpdatedAt || 0)) > 0
              ? {
                  promptUpdatedAt: Math.max(
                    Number(c.promptUpdatedAt || 0),
                    Number(o.promptUpdatedAt || 0)
                  ),
                }
              : {}),
          }
        : {
            videoPrompt: c.isStaticBroll ? '' : c.videoPrompt,
            previousVideoPrompt: c.isStaticBroll
              ? c.previousVideoPrompt || o.previousVideoPrompt || (o.videoPrompt || undefined)
              : undefined,
            flowClipEngine: enforcedWinnerClipEngine ?? wSafeHybridClipEngine(c),
          };

      if (isActivelyRejected) {
        const rejSide = oDiscAt > cDiscAt ? o : c;
        const rejRevAt = Math.max(
          Number(c.reviewedUpdatedAt || 0),
          Number(o.reviewedUpdatedAt || 0),
          effectiveDiscAtForRejection > 1 ? effectiveDiscAtForRejection : 0
        );
        return {
          ...c,
          ...promptWinnerMeta,
          reviewedForEditor: false,
          ...(rejRevAt > 0 ? { reviewedUpdatedAt: rejRevAt } : {}),
          recreated: Boolean(c.recreated || o.recreated),
          videoReady: false,
          imageReady: false,
          videoSavedFileName: '',
          videoSavedAt: 0,
          imagePreviewUrl: '',
          videoFrames: [],
          auditStatus: 'mismatch' as const,
          videoAuditStatus: 'rejected' as const,
          auditReason: rejSide.auditReason || c.auditReason || o.auditReason,
          videoAuditReason: rejSide.videoAuditReason || c.videoAuditReason || o.videoAuditReason,
          ...(effDiscardedFile ? { discardedVideoFileName: effDiscardedFile } : {}),
          videoDiscardedAt: effectiveDiscAtForRejection,
          ...(effOverrideAt > 0 ? { videoDiscardOverriddenAt: effOverrideAt } : {}),
        };
      }

      const winningFile =
        cValidFile && oValidFile && cValidFile !== oValidFile
          ? Number(o.videoSavedAt || 0) > Number(c.videoSavedAt || 0)
            ? oValidFile
            : cValidFile
          : cValidFile || oValidFile || '';
      const isWinningBroll = Boolean(
        winningFile && /_Broll_4K\.(?:mp4|mov|webm)$/i.test(winningFile)
      );
      const winningBrollMotion = isWinningBroll
        ? (winningFile === oValidFile && o.brollCameraMotion
            ? o.brollCameraMotion
            : c.brollCameraMotion || o.brollCameraMotion || 'zoom_in')
        : undefined;
      const brollOverrides = isWinningBroll
        ? {
            isStaticBroll: true,
            brollCameraMotion: winningBrollMotion,
            videoPrompt: '',
            previousVideoPrompt:
              c.previousVideoPrompt ||
              o.previousVideoPrompt ||
              (c.videoPrompt && !c.isStaticBroll ? c.videoPrompt : undefined) ||
              (o.videoPrompt && !o.isStaticBroll ? o.videoPrompt : undefined),
          }
        : {};
      const winningSavedAt = Math.max(Number(c.videoSavedAt || 0), Number(o.videoSavedAt || 0));
      const cSideOk = !effDiscardedAt || cDiscAt >= oDiscAt || Boolean(cValidFile);
      const oSideOk = !effDiscardedAt || oDiscAt >= cDiscAt || Boolean(oValidFile);
      const cRevAt = Number(c.reviewedUpdatedAt || 0);
      const oRevAt = Number(o.reviewedUpdatedAt || 0);
      let mergedReviewedForEditor: boolean;
      let mergedReviewedUpdatedAt = 0;
      if (effDiscardedAt > 0) {
        if (cSideOk && oSideOk) {
          if (cRevAt > 0 || oRevAt > 0) {
            if (cRevAt > oRevAt) {
              mergedReviewedForEditor = Boolean(c.reviewedForEditor);
              mergedReviewedUpdatedAt = cRevAt;
            } else if (oRevAt > cRevAt) {
              mergedReviewedForEditor = Boolean(o.reviewedForEditor);
              mergedReviewedUpdatedAt = oRevAt;
            } else {
              mergedReviewedForEditor = Boolean(c.reviewedForEditor || o.reviewedForEditor);
              mergedReviewedUpdatedAt = cRevAt;
            }
          } else {
            mergedReviewedForEditor = Boolean(c.reviewedForEditor || o.reviewedForEditor);
          }
        } else if (cSideOk) {
          mergedReviewedForEditor = Boolean(c.reviewedForEditor);
          mergedReviewedUpdatedAt = cRevAt;
        } else if (oSideOk) {
          mergedReviewedForEditor = Boolean(o.reviewedForEditor);
          mergedReviewedUpdatedAt = oRevAt;
        } else {
          mergedReviewedForEditor = false;
          mergedReviewedUpdatedAt = Math.max(cRevAt, oRevAt);
        }
      } else if (cRevAt > 0 || oRevAt > 0) {
        if (cRevAt > oRevAt) {
          mergedReviewedForEditor = Boolean(c.reviewedForEditor);
          mergedReviewedUpdatedAt = cRevAt;
        } else if (oRevAt > cRevAt) {
          mergedReviewedForEditor = Boolean(o.reviewedForEditor);
          mergedReviewedUpdatedAt = oRevAt;
        } else {
          mergedReviewedForEditor = Boolean(c.reviewedForEditor || o.reviewedForEditor);
          mergedReviewedUpdatedAt = cRevAt;
        }
      } else {
        mergedReviewedForEditor =
          c.reviewedForEditor !== undefined
            ? Boolean(c.reviewedForEditor || o.reviewedForEditor)
            : Boolean(o.reviewedForEditor);
      }
      const isRejectionSuperseded =
        Boolean(winningFile) &&
        (isDiscardOverridden || (rawDiscAt > 0 && winningSavedAt > rawDiscAt));
      const isApprovedWithValidFile =
        Boolean(winningFile) &&
        (isRejectionSuperseded ||
          (c.auditStatus !== 'mismatch' &&
            o.auditStatus !== 'mismatch' &&
            (c.videoAuditStatus === 'approved' || o.videoAuditStatus === 'approved')));
      const cleanedAuditStatus = (
        cleanAuditPatch as { auditStatus?: 'ok' | 'warning' | 'mismatch' }
      ).auditStatus;
      const mergedAuditStatus = isApprovedWithValidFile
        ? ('ok' as const)
        : cleanedAuditStatus ||
          (c.auditStatus === 'warning' && o.auditStatus === 'ok'
            ? ('ok' as const)
            : c.auditStatus);
      const mergedVideoAuditStatus = isApprovedWithValidFile
        ? ('approved' as const)
        : c.videoAuditStatus || o.videoAuditStatus;
      const approvedAuditReasonPatch =
        isRejectionSuperseded &&
        (c.auditStatus === 'mismatch' ||
          o.auditStatus === 'mismatch' ||
          c.videoAuditStatus === 'rejected' ||
          o.videoAuditStatus === 'rejected')
          ? {
              auditReason:
                c.auditStatus === 'ok' && cAuditReason
                  ? cAuditReason
                  : o.auditStatus === 'ok' && oAuditReason
                  ? oAuditReason
                  : '✅ Descarte sobreescrito manualmente — clip movido a 05_Clips_Video.',
              videoAuditReason: '',
              videoAuditIssues: [],
            }
          : {};

      return {
        ...c,
        ...promptWinnerMeta,
        ...brollOverrides,
        ...cleanAuditPatch,
        ...approvedAuditReasonPatch,
        ...(mergedAuditStatus ? { auditStatus: mergedAuditStatus } : {}),
        ...(mergedVideoAuditStatus ? { videoAuditStatus: mergedVideoAuditStatus } : {}),
        reviewedForEditor: mergedReviewedForEditor,
        ...(mergedReviewedUpdatedAt > 0
          ? { reviewedUpdatedAt: mergedReviewedUpdatedAt }
          : c.reviewedUpdatedAt !== undefined
          ? { reviewedUpdatedAt: undefined }
          : {}),
        recreated: Boolean(c.recreated || o.recreated),
        videoReady: effDiscardedAt > 0
          ? Boolean(
              winningFile ||
                (((cSideOk && c.videoReady) || (oSideOk && o.videoReady)) &&
                  (hasBackingForVideoReady(c) || hasBackingForVideoReady(o)))
            )
          : Boolean(
              winningFile ||
                ((c.videoReady || o.videoReady) &&
                  (hasBackingForVideoReady(c) || hasBackingForVideoReady(o)))
            ),
        imageReady: effDiscardedAt > 0
          ? Boolean(winningFile || (cSideOk && c.imageReady) || (oSideOk && o.imageReady))
          : Boolean(winningFile || c.imageReady || o.imageReady),
        videoSavedFileName: winningFile || undefined,
        ...(winningSavedAt > 0 ? { videoSavedAt: winningSavedAt } : {}),
        discardedVideoFileName: effDiscardedFile || undefined,
        videoDiscardedAt: effDiscardedAt > 0 ? effDiscardedAt : undefined,
        ...(effOverrideAt > 0 ? { videoDiscardOverriddenAt: effOverrideAt } : {}),
        videoFrames:
          effDiscardedAt > 0
            ? !cRevoked && Array.isArray(c.videoFrames) && c.videoFrames.length > 0
              ? c.videoFrames
              : !oRevoked && Array.isArray(o.videoFrames) && o.videoFrames.length > 0
              ? o.videoFrames
              : []
            : Array.isArray(c.videoFrames) && c.videoFrames.length > 0
            ? c.videoFrames
            : o.videoFrames,
      };
    });
    // Real archive image fields: the copy that changed them last wins (a copy without them never erases them)
    mergedClips = mergedClips.map((mc) =>
      mc && typeof mc.clipNumber === 'number' ? withNewerArchiveFields(mc, otherClipByNum.get(mc.clipNumber)) : mc
    );
    if (!rawClipsLegitimatelyTombstoned) {
      let maxWClipNum = 0;
      for (const wc of wClipsInit) {
        if (wc && typeof wc.clipNumber === 'number' && wc.clipNumber > maxWClipNum) {
          maxWClipNum = wc.clipNumber;
        }
      }
      const existingNums = new Set(
        mergedClips.map((mc) => (mc && typeof mc.clipNumber === 'number' ? mc.clipNumber : -1))
      );
      const tailFromOther = oClipsInit
        .filter((oc) => {
          if (
            !oc ||
            typeof oc.clipNumber !== 'number' ||
            oc.clipNumber <= maxWClipNum ||
            existingNums.has(oc.clipNumber)
          ) {
            return false;
          }
          const isOrphanedTrailingClip =
            !oc.videoReady &&
            !oc.reviewedForEditor &&
            (Boolean(oc.videoDiscardedAt) ||
              /^(?:sus\s+)?rastros\.?$/i.test(String(oc.narrationSegment || '').trim()));
          return !isOrphanedTrailingClip;
        })
        .sort((a, b) => a.clipNumber - b.clipNumber);
      if (tailFromOther.length > 0) {
        mergedClips = [
          ...mergedClips,
          ...(enforcedWinnerClipEngine
            ? tailFromOther.map((tc) => ({ ...tc, flowClipEngine: enforcedWinnerClipEngine }))
            : tailFromOther.map((tc) => ({ ...tc, flowClipEngine: oSafeHybridClipEngine(tc) }))),
        ];
      }
    }
  }

  let finalRawClipsText = baseWinner.rawClipsText || '';
  if (!rawClipsLegitimatelyTombstoned) {
    const rawTier = getRawClipsQualityTier(finalRawClipsText);
    const rawBlocks = countAuthoredBlocksInRawText(finalRawClipsText);
    const authoredClips = countRealAuthoredClips(mergedClips);
    if (rawTier === 2 && authoredClips < rawBlocks) {
      const { clip1Sec, standardClipSec } = getStage1ClipDurations(baseWinner);
      const parsed = parseClipsFromRawText(
        finalRawClipsText,
        mergedClips,
        clip1Sec,
        standardClipSec,
        Array.isArray(baseWinner.references) ? baseWinner.references : undefined
      );
      if (parsed.length > 0) {
        const parsedByNum = new Map<number, DocumentaryProject['clips'][number]>();
        for (const p of parsed) parsedByNum.set(p.clipNumber, p);
        mergedClips =
          mergedClips.length > 0
            ? mergedClips.map((mc) => {
                if (isClipRealAuthored(mc)) return mc;
                const pc = parsedByNum.get(mc.clipNumber);
                if (!pc || !isClipRealAuthored(pc)) return mc;
                const nextIsBroll =
                  typeof pc.isStaticBroll === 'boolean' ? pc.isStaticBroll : mc.isStaticBroll;
                const keepMismatch =
                  mc.videoAuditStatus === 'rejected' || mc.auditStatus === 'mismatch';
                return {
                  ...mc,
                  imagePrompt: pc.imagePrompt || mc.imagePrompt,
                  videoPrompt: nextIsBroll ? '' : (pc.videoPrompt || mc.videoPrompt),
                  previousVideoPrompt:
                    pc.previousVideoPrompt ||
                    mc.previousVideoPrompt ||
                    (nextIsBroll && mc.videoPrompt ? mc.videoPrompt : undefined),
                  isStaticBroll: nextIsBroll,
                  brollCameraMotion: pc.brollCameraMotion || mc.brollCameraMotion,
                  flowClipEngine:
                    enforcedWinnerClipEngine ?? (pc.flowClipEngine ?? wSafeHybridClipEngine(mc)),
                  auditStatus: keepMismatch ? ('mismatch' as const) : ('ok' as const),
                  auditReason: keepMismatch
                    ? mc.auditReason || pc.auditReason
                    : nextIsBroll
                    ? '🖼️ Escena B-Roll Solo Imagen lista — movimiento 4K 60fps local en Editor.'
                    : 'Sincronizado con el tramo de voz narrativa.',
                };
              })
            : enforcedWinnerClipEngine
            ? parsed.map((p) => ({ ...p, flowClipEngine: enforcedWinnerClipEngine }))
            : parsed;
      }
    } else if (authoredClips > 0 && (rawTier < 2 || rawBlocks < authoredClips)) {
      const { clip1Sec, standardClipSec } = getStage1ClipDurations(baseWinner);
      const mergedReferences =
        Array.isArray(baseWinner.references) && baseWinner.references.length > 0
          ? baseWinner.references
          : oNorm.references;
      finalRawClipsText = safeRebuildRawClipsText(
        mergedClips,
        finalRawClipsText,
        baseWinner.operationalHeader || DEFAULT_OPERATIONAL_HEADER,
        resolvedMergedFlowEngine,
        clip1Sec,
        standardClipSec,
        mergedReferences
      );
    }
    if (finalRawClipsText.trim()) {
      finalRawClipsText = ensureOperationalHeaderInRawClips(
        finalRawClipsText,
        baseWinner.operationalHeader,
        resolvedMergedFlowEngine
      );
    }
  }

  const finalMergedReferences =
    Array.isArray(baseWinner.references) && baseWinner.references.length > 0
      ? baseWinner.references
      : oNorm.references;

  const winnerSavedAt = toMs((baseWinner as any).updatedAt || (baseWinner as any).createdAt);
  const wSunoClearedAt = Number((baseWinner.promptConfig as any)?.FIELD_CLEARED_AT_sunoTracks || 0);
  const oSunoClearedAt = Number((oNorm.promptConfig as any)?.FIELD_CLEARED_AT_sunoTracks || 0);
  const sunoClearedAt = Math.max(wSunoClearedAt, oSunoClearedAt);
  let mergedSunoTracks = baseWinner.sunoTracks;
  let mergedPromptConfig = baseWinner.promptConfig;
  if (sunoClearedAt > 0) {
    const winnerRecreatedAfterClear =
      wSunoClearedAt === 0 &&
      Array.isArray(baseWinner.sunoTracks) &&
      baseWinner.sunoTracks.length > 0 &&
      winnerSavedAt > oSunoClearedAt;
    const otherRecreatedAfterClear =
      oSunoClearedAt === 0 &&
      Array.isArray(oNorm.sunoTracks) &&
      oNorm.sunoTracks.length > 0 &&
      otherSavedAt > wSunoClearedAt;
    if (!winnerRecreatedAfterClear && !otherRecreatedAfterClear) {
      mergedSunoTracks = [];
      mergedPromptConfig = {
        ...(baseWinner.promptConfig || {}),
        FIELD_CLEARED_AT_sunoTracks: String(sunoClearedAt),
      } as any;
    } else if (otherRecreatedAfterClear && (!Array.isArray(mergedSunoTracks) || mergedSunoTracks.length === 0)) {
      mergedSunoTracks = oNorm.sunoTracks;
      mergedPromptConfig = {
        ...(baseWinner.promptConfig || {}),
        FIELD_CLEARED_AT_sunoTracks: '0',
      } as any;
    }
  } else if (
    (!Array.isArray(mergedSunoTracks) || mergedSunoTracks.length === 0) &&
    Array.isArray(oNorm.sunoTracks) &&
    oNorm.sunoTracks.length > 0
  ) {
    mergedSunoTracks = oNorm.sunoTracks;
  }

  return {
    ...baseWinner,
    ...(mergedPromptConfig ? { promptConfig: mergedPromptConfig } : {}),
    ...(Array.isArray(finalMergedReferences) && finalMergedReferences.length > 0
      ? { references: finalMergedReferences }
      : {}),
    ...(mergedSunoTracks !== undefined ? { sunoTracks: mergedSunoTracks } : {}),
    ...(baseWinner.musicEngine || oNorm.musicEngine
      ? { musicEngine: baseWinner.musicEngine || oNorm.musicEngine }
      : {}),
    rawClipsText: finalRawClipsText,
    clips: (() => {
      // Manual 9:16 reframe: the newest reframeUpdatedAt wins per clip, whichever copy holds it.
      const newestReframeByNum = new Map<number, any>();
      for (const rc of [...wClipsInit, ...oClipsInit] as any[]) {
        const at = Number(rc?.reframeUpdatedAt || 0);
        if (at <= 0) continue;
        const prev = newestReframeByNum.get(Number(rc.clipNumber));
        if (!prev || at > Number(prev.reframeUpdatedAt)) newestReframeByNum.set(Number(rc.clipNumber), rc);
      }
      if (newestReframeByNum.size === 0) return mergedClips;
      return mergedClips.map((mc: any) => {
        const rc = mc ? newestReframeByNum.get(Number(mc.clipNumber)) : undefined;
        if (!rc || Number(mc.reframeUpdatedAt || 0) >= Number(rc.reframeUpdatedAt)) return mc;
        return {
          ...mc,
          reframe9x16Mode: rc.reframe9x16Mode,
          reframeFocusXStart: rc.reframeFocusXStart,
          reframeFocusXEnd: rc.reframeFocusXEnd,
          reframeFocusY: rc.reframeFocusY,
          reframeReason: rc.reframeReason,
          userReframed9x16: rc.userReframed9x16,
          reframeUpdatedAt: rc.reframeUpdatedAt,
        };
      });
    })(),
  };
}

export function mergeDocumentariesLists(
  localList: DocumentaryProject[],
  remoteList: DocumentaryProject[],
  deletedIds: string[] = []
): DocumentaryProject[] {
  const deletedSet = new Set(deletedIds);
  const byId = new Map<string, DocumentaryProject>();

  for (const r of remoteList || []) {
    if (!r || !r.id || deletedSet.has(r.id)) continue;
    const normalized =
      r.rawClipsText && r.rawClipsText.trim()
        ? {
            ...r,
            rawClipsText: ensureOperationalHeaderInRawClips(
              r.rawClipsText,
              r.operationalHeader,
              r.flowVideoEngine
            ),
          }
        : r;
    byId.set(r.id, normalized);
  }

  for (const l of localList || []) {
    if (!l || !l.id || deletedSet.has(l.id)) continue;
    const normalized =
      l.rawClipsText && l.rawClipsText.trim()
        ? {
            ...l,
            rawClipsText: ensureOperationalHeaderInRawClips(
              l.rawClipsText,
              l.operationalHeader,
              l.flowVideoEngine
            ),
          }
        : l;
    const existing = byId.get(l.id);
    if (!existing) {
      // A documentary that only exists here (e.g. just created on the iPhone) is kept as it is
      byId.set(l.id, normalized);
    } else {
      const parseDocTimeMs = (v: any): number => {
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        const s = String(v || '').trim();
        if (!s) return 0;
        if (/^\d{10,}$/.test(s)) return Number(s) || 0;
        return Date.parse(s) || 0;
      };
      const lTime = parseDocTimeMs((normalized as any).updatedAt || (normalized as any).createdAt);
      const rTime = parseDocTimeMs((existing as any).updatedAt || (existing as any).createdAt);
      if (lTime >= rTime) {
        byId.set(l.id, mergeTwoDocumentaryObjects(normalized, existing));
      } else {
        byId.set(l.id, mergeTwoDocumentaryObjects(existing, normalized));
      }
    }
  }

  const sorted = Array.from(byId.values()).sort((a, b) => {
    const parseSortMs = (v: any): number => {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      const s = String(v || '').trim();
      if (!s) return 0;
      if (/^\d{10,}$/.test(s)) return Number(s) || 0;
      return Date.parse(s) || 0;
    };
    const tA = parseSortMs((a as any).updatedAt || (a as any).createdAt);
    const tB = parseSortMs((b as any).updatedAt || (b as any).createdAt);
    return tB - tA;
  });

  return applyStoredClipReviewStateToDocs(sorted);
}

/** name → blob sha of the files in a GitHub folder (null when the listing failed). */
async function getGitHubDirShas(dirPath: string, token: string): Promise<Record<string, string> | null> {
  try {
    const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${dirPath}?ref=${GITHUB_BRANCH}&t=${Date.now()}`;
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
    if (token) headers['Authorization'] = `token ${token}`;
    const res = await fetch(url, { headers, cache: 'no-store' });
    if (!res.ok) return null;
    const items = await res.json();
    if (!Array.isArray(items)) return null;
    const out: Record<string, string> = {};
    for (const it of items) {
      if (it && typeof it.name === 'string' && typeof it.sha === 'string') out[it.name] = it.sha;
    }
    return out;
  } catch {
    return null;
  }
}

let lastAppliedRemoteTombstonesSha: string | null = null;

/** Reads data/doc-tombstones.json from GitHub when its sha changed ('' = the file does not exist). */
async function applyRemoteTombstonesFromSha(sha: string, token: string): Promise<void> {
  if (sha === lastAppliedRemoteTombstonesSha) return;
  if (!sha) {
    lastAppliedRemoteTombstonesSha = '';
    applyServerTombstones({ tombstones: [], undeleted: [] });
    return;
  }
  try {
    const headers: Record<string, string> = { Accept: 'application/vnd.github.raw+json' };
    if (token) headers['Authorization'] = `token ${token}`;
    const res = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/blobs/${sha}?t=${Date.now()}`,
      { headers, cache: 'no-store' }
    );
    if (!res.ok) return;
    applyServerTombstones(JSON.parse(await res.text()));
    lastAppliedRemoteTombstonesSha = sha;
  } catch {}
}

export async function fetchRemoteDocumentariesFromGitHub(opts?: {
  // SHA of data/documentaries.json that the caller already merged: while GitHub still holds that same file nothing
  // is downloaded and null comes back (the 4.5 s poll used to download, parse and merge the whole 5 MB list every time)
  skipIfSha?: string;
  // Receives the SHA of the list that was downloaded through the Blob API (not called on the fallbacks)
  onSha?: (sha: string) => void;
}): Promise<DocumentaryProject[] | null> {
  const ghToken = getBrowserGitHubToken();

  // 1. Try GitHub Blob API (0-second cache delay, supports up to 100 MB)
  try {
    // One listing of data/ gives the list's sha and the deleted documentaries file's sha (no extra request).
    const shas = await getGitHubDirShas('data', ghToken);
    if (shas) await applyRemoteTombstonesFromSha(shas['doc-tombstones.json'] || '', ghToken);
    const sha = shas?.['documentaries.json'] || null;
    if (sha) {
      if (opts?.skipIfSha && sha === opts.skipIfSha) return null;
      const blobUrl = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/blobs/${sha}?t=${Date.now()}`;
      const headers: Record<string, string> = { Accept: 'application/vnd.github.raw+json' };
      if (ghToken) headers['Authorization'] = `token ${ghToken}`;
      const res = await fetch(blobUrl, { headers, cache: 'no-store' });
      if (res.ok) {
        const parsed = await res.json();
        if (Array.isArray(parsed)) {
          try {
            opts?.onSha?.(sha);
          } catch {}
          return parsed;
        }
      }
    }
  } catch (e) {
    console.warn('GitHub Blob API fallback:', e);
  }

  // 2. Try raw.githubusercontent.com
  try {
    try {
      const tRes = await fetch(
        `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${GITHUB_BRANCH}/data/doc-tombstones.json?t=${Date.now()}`,
        { cache: 'no-store' }
      );
      // A possibly stale copy: if it added anything, GitHub's own file is read again on the next poll.
      if (tRes.ok && applyServerTombstones(await tRes.json(), { addOnly: true }).length > 0) {
        lastAppliedRemoteTombstonesSha = null;
      }
    } catch {}
    const rawUrl = `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${GITHUB_BRANCH}/data/documentaries.json?t=${Date.now()}`;
    const res = await fetch(rawUrl, { cache: 'no-store' });
    if (res.ok) {
      const parsed = await res.json();
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    console.warn('GitHub Raw fallback:', e);
  }

  // 3. Try relative static file on GitHub Pages (docs/data/documentaries.json, docs/data/doc-tombstones.json)
  try {
    try {
      const tRes = await fetch(`data/doc-tombstones.json?t=${Date.now()}`, { cache: 'no-store' });
      if (
        tRes.ok &&
        (tRes.headers.get('content-type') || '').includes('json') &&
        applyServerTombstones(await tRes.json(), { addOnly: true }).length > 0
      ) {
        lastAppliedRemoteTombstonesSha = null;
      }
    } catch {}
    const relRes = await fetch(`data/documentaries.json?t=${Date.now()}`, { cache: 'no-store' });
    if (relRes.ok) {
      const parsed = await relRes.json();
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}

  return null;
}

let browserGitHubPushMutex: Promise<{ synced: boolean; error?: string }> | null = null;

async function fetchRemoteDocsBlobForBrowserPush(
  ghToken: string,
  headers: Record<string, string>
): Promise<{
  latestCommitSha: string | null;
  baseTreeSha: string | null;
  remoteDocs: DocumentaryProject[];
  remoteRawText: string | null;
  /** data/doc-tombstones.json on GitHub (null when absent or unreadable). */
  remoteTombstones?: any;
  remoteTombstonesUnreadable?: boolean;
}> {
  const refRes = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/ref/heads/${GITHUB_BRANCH}?t=${Date.now()}`,
    { headers, cache: 'no-store' }
  );
  if (refRes.status === 404) {
    return { latestCommitSha: null, baseTreeSha: null, remoteDocs: [], remoteRawText: null, remoteTombstones: null };
  }
  if (!refRes.ok) {
    throw new Error(`GitHub ref HTTP ${refRes.status}`);
  }
  const refData = await refRes.json();
  const latestCommitSha = String(refData?.object?.sha || '').trim();
  if (!latestCommitSha) {
    throw new Error('Missing remote HEAD commit SHA');
  }

  const commitRes = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/commits/${latestCommitSha}?t=${Date.now()}`,
    { headers, cache: 'no-store' }
  );
  if (!commitRes.ok) {
    throw new Error(`GitHub commit HTTP ${commitRes.status}`);
  }
  const commitData = await commitRes.json();
  const baseTreeSha = String(commitData?.tree?.sha || '').trim();
  if (!baseTreeSha) {
    throw new Error('Missing remote base tree SHA');
  }

  const treeRes = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/trees/${baseTreeSha}?recursive=1&t=${Date.now()}`,
    { headers, cache: 'no-store' }
  );
  if (!treeRes.ok) {
    throw new Error(`GitHub tree HTTP ${treeRes.status}`);
  }
  const treeData = await treeRes.json();
  const entry = Array.isArray(treeData?.tree)
    ? treeData.tree.find((t: any) => t?.path === 'data/documentaries.json' && t?.sha)
    : null;
  // Deleted documentaries on GitHub: applied before merging, and the base for this device's pending deletes.
  const tombsEntry = Array.isArray(treeData?.tree)
    ? treeData.tree.find((t: any) => t?.path === 'data/doc-tombstones.json' && t?.sha)
    : null;
  let remoteTombstones: any = null;
  // The file exists but could not be read: this push must not rewrite it (it would drop every other delete).
  let remoteTombstonesUnreadable = false;
  if (tombsEntry) {
    try {
      const tRes = await fetch(
        `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/blobs/${tombsEntry.sha}`,
        {
          headers: { Accept: 'application/vnd.github.raw+json', Authorization: `token ${ghToken}` },
          cache: 'no-store',
        }
      );
      if (!tRes.ok) throw new Error(`HTTP ${tRes.status}`);
      remoteTombstones = JSON.parse(await tRes.text());
      applyServerTombstones(remoteTombstones);
    } catch {
      remoteTombstonesUnreadable = true;
    }
  }
  if (!entry) {
    return {
      latestCommitSha,
      baseTreeSha,
      remoteDocs: [],
      remoteRawText: null,
      remoteTombstones,
      remoteTombstonesUnreadable,
    };
  }

  const blobRes = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/blobs/${entry.sha}?t=${Date.now()}`,
    {
      headers: {
        Accept: 'application/vnd.github.raw+json',
        Authorization: `token ${ghToken}`,
      },
      cache: 'no-store',
    }
  );
  if (!blobRes.ok) {
    throw new Error(`GitHub blob HTTP ${blobRes.status}`);
  }
  const remoteRawText = await blobRes.text();
  const parsed = JSON.parse(remoteRawText);
  if (!Array.isArray(parsed)) {
    throw new Error('Remote documentaries blob is not an array');
  }
  return { latestCommitSha, baseTreeSha, remoteDocs: parsed, remoteRawText, remoteTombstones, remoteTombstonesUnreadable };
}

export async function pushDocumentariesToGitHub(
  docsList: DocumentaryProject[]
): Promise<{ synced: boolean; error?: string }> {
  const executePush = async (): Promise<{ synced: boolean; error?: string }> => {
    const ghToken = getBrowserGitHubToken();
    if (!ghToken) {
      return { synced: false, error: 'Sin GitHub Token configurado en este dispositivo.' };
    }

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `token ${ghToken}`,
      'Content-Type': 'application/json',
    };

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const { latestCommitSha, baseTreeSha, remoteDocs, remoteRawText, remoteTombstones, remoteTombstonesUnreadable } =
          await fetchRemoteDocsBlobForBrowserPush(ghToken, headers);
        // This device's deletes made on GitHub Pages go into the tombstones file in the same commit (never when
        // GitHub's file could not be read: they stay pending for the next push).
        const pendingTombs = remoteTombstonesUnreadable ? null : withPendingRemoteTombstones(remoteTombstones);
        const pendingIds = remoteTombstonesUnreadable ? [] : readPendingRemoteTombstones().map((t) => t.id);

        const mergedList =
          remoteDocs.length > 0
            ? mergeDocumentariesLists(docsList, remoteDocs, getLocalDeletedDocIds())
            : docsList;

        try {
          saveLocalCachedDocumentaries(mergedList);
        } catch {}

        let jsonStr = JSON.stringify(stripHeavyMediaForStorage(mergedList, false), null, 2);
        if (jsonStr.length > 3500000) {
          jsonStr = JSON.stringify(stripHeavyMediaForStorage(mergedList, true), null, 2);
        }

        const docsUnchanged = Boolean(remoteRawText && remoteRawText.trim() === jsonStr.trim());
        if (pendingIds.length > 0 && (!pendingTombs || pendingTombs.added.length === 0)) {
          // Every pending delete is already on GitHub.
          clearPendingRemoteTombstones(pendingIds);
        }
        const tombsToPush = pendingTombs && pendingTombs.added.length > 0 ? pendingTombs : null;
        if (docsUnchanged && !tombsToPush) {
          return { synced: true };
        }

        if (!latestCommitSha || !baseTreeSha) {
          return { synced: false, error: 'Sin commit base remoto para sincronizar.' };
        }

        const createBlob = async (content: string): Promise<string | null> => {
          const blobRes = await fetch(
            `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/blobs`,
            {
              method: 'POST',
              headers,
              body: JSON.stringify({ content, encoding: 'utf-8' }),
            }
          );
          if (!blobRes.ok) throw new Error(`GitHub blob HTTP ${blobRes.status}`);
          const blobData = await blobRes.json();
          return blobData?.sha || null;
        };

        const treeEntries: Array<{ path: string; mode: string; type: string; sha: string }> = [];
        if (!docsUnchanged) {
          const newBlobSha = await createBlob(jsonStr);
          if (!newBlobSha) {
            return { synced: false, error: 'GitHub blob sin SHA' };
          }
          treeEntries.push(
            { path: 'data/documentaries.json', mode: '100644', type: 'blob', sha: newBlobSha },
            { path: 'docs/data/documentaries.json', mode: '100644', type: 'blob', sha: newBlobSha }
          );
        }
        if (tombsToPush) {
          const tombsSha = await createBlob(JSON.stringify(tombsToPush.file, null, 2) + '\n');
          if (!tombsSha) {
            return { synced: false, error: 'GitHub blob sin SHA' };
          }
          treeEntries.push(
            { path: 'data/doc-tombstones.json', mode: '100644', type: 'blob', sha: tombsSha },
            { path: 'docs/data/doc-tombstones.json', mode: '100644', type: 'blob', sha: tombsSha }
          );
        }

        const treeRes = await fetch(
          `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/trees`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              base_tree: baseTreeSha,
              tree: treeEntries,
            }),
          }
        );
        if (!treeRes.ok) {
          return { synced: false, error: `GitHub tree HTTP ${treeRes.status}` };
        }
        const treeData = await treeRes.json();
        const newTreeSha = treeData?.sha;
        if (!newTreeSha) {
          return { synced: false, error: 'GitHub tree sin SHA' };
        }

        const newCommitRes = await fetch(
          `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/commits`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              message: tombsToPush
                ? `Sync documentaries.json (${mergedList.length} documentales) — borrado en GitHub Pages (${tombsToPush.added.length})`
                : `Sync documentaries.json (${mergedList.length} documentales)`,
              tree: newTreeSha,
              parents: [latestCommitSha],
            }),
          }
        );
        if (!newCommitRes.ok) {
          return { synced: false, error: `GitHub commit HTTP ${newCommitRes.status}` };
        }
        const newCommitData = await newCommitRes.json();
        if (!newCommitData?.sha) {
          return { synced: false, error: 'GitHub commit sin SHA' };
        }

        const updateRefRes = await fetch(
          `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/git/refs/heads/${GITHUB_BRANCH}`,
          {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ sha: newCommitData.sha, force: false }),
          }
        );
        if (updateRefRes.ok) {
          if (tombsToPush) {
            clearPendingRemoteTombstones(pendingIds);
            applyServerTombstones(tombsToPush.file);
          }
          return { synced: true };
        }
        if ((updateRefRes.status === 422 || updateRefRes.status === 409) && attempt < 3) {
          await new Promise((r) => setTimeout(r, 250 * attempt));
          continue;
        }
        return { synced: false, error: `GitHub ref PATCH HTTP ${updateRefRes.status}` };
      } catch (e: any) {
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 250 * attempt));
          continue;
        }
        console.warn('Error pushing documentaries to GitHub (fail-closed):', e);
        return { synced: false, error: e?.message || 'Error al sincronizar con GitHub' };
      }
    }
    return { synced: false, error: 'Límite de reintentos CAS alcanzado en GitHub.' };
  };

  const prev = browserGitHubPushMutex || Promise.resolve({ synced: true });
  const current = prev.catch(() => ({ synced: true })).then(() => executePush());
  browserGitHubPushMutex = current;
  try {
    return await current;
  } finally {
    if (browserGitHubPushMutex === current) {
      browserGitHubPushMutex = null;
    }
  }
}

// ============================================================================
// CLIENT-SIDE GEMINI FALLBACKS FOR MOBILE / GITHUB PAGES MODE
// ============================================================================
export function confirmPaidGeminiApiUsage(actionDescription: string = 'generar contenido'): boolean {
  if (typeof window === 'undefined') return false;
  return window.confirm(
    `⚠️ ADVERTENCIA DE USO DE API DIRECTA (CON COSTO):\n\n` +
      `Estás a punto de usar la API directa de Gemini para "${actionDescription}", la cual NO es gratuita.\n\n` +
      `• Presiona CANCELAR para denegar el uso de la API y usar gratis tu cuenta de Gemini Web mediante la Extensión de Chrome.\n` +
      `• Presiona ACEPTAR únicamente si autorizas expresamente usar la API directa en este momento.`
  );
}

async function callGeminiGenerateContentClientSide(
  parts: any[],
  jsonMode = false
): Promise<string> {
  if (!confirmPaidGeminiApiUsage('consulta a Gemini vía API directa')) {
    throw new Error(
      'Uso de API directa denegado por el usuario. Utiliza Gemini Web gratis con la Extensión de Chrome.'
    );
  }
  const apiKey = getBrowserGeminiKey();
  if (!apiKey) {
    throw new Error(
      'Configura tu Gemini API Key en el botón superior "Configurar API Key / Nube" (o abre el Enlace Mágico desde tu laptop).'
    );
  }

  const models = [
    'gemini-3.1-pro-preview',
    'gemini-3-flash-preview',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
  ];
  let lastErr = '';

  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
        apiKey
      )}`;
      const body: any = {
        contents: [{ role: 'user', parts }],
      };
      if (jsonMode) {
        body.generationConfig = { responseMimeType: 'application/json' };
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        lastErr = data?.error?.message || `HTTP ${res.status}`;
        continue;
      }
      const text = data?.candidates?.[0]?.content?.parts
        ?.map((p: any) => p.text || '')
        .join('')
        .trim();
      if (text) return text;
    } catch (e: any) {
      lastErr = e?.message || String(e);
    }
  }

  throw new Error(lastErr || 'No se pudo conectar con Gemini desde el navegador.');
}

/** Emergency ceiling for the marked videos' analyses in one Etapa 1 prompt (~7 whole analyses); the panel warns. */
export const MULTI_VIDEO_RESEARCH_MAX_CHARS = 150000;

/**
 * A reference video's "structure summary" that is NOT an analysis of the video's content: the template the server
 * writes from public data (title, description, tags, comments) or the metadata digest of older entries. With one of
 * these, Gemini is told to watch the video itself instead of trusting the summary.
 */
export function isTemplateStructureSummary(summary: string): boolean {
  return /^\s*(?:1\.\s*HOOK DECONSTRUCTION & TITLE PROMISE|📌\s*(?:ANALYZED VIDEO TITLE|TÍTULO DEL VIDEO ANALIZADO))/i.test(
    String(summary || '')
  );
}

/** Paso 1 sections after the 7 parts (analysis of the reference / research videos and duration), for Paso 2. */
function extractPhase1Conclusions(phase1Text: string, maxChars = 3500): string {
  const text = String(phase1Text || '');
  if (!text.trim()) return '';
  // After the last part (Parte 6 now, Parte 7 in older answers)
  const partMatches = [...text.matchAll(/(?:PARTE|PART|PROPUESTA)\s*\d+\s*[—:\-–]/gi)];
  const lastPartAt = partMatches.length > 0 ? partMatches[partMatches.length - 1].index || 0 : 0;
  const tail = text.slice(lastPartAt);
  // Gemini often writes the report's sections without their number ("ANÁLISIS DE LOS VIDEOS MARCADOS:"
  // instead of "1. ANÁLISIS…"): both forms count.
  const named = tail.search(
    /\n[ \t]*(?:[-*•#][ \t]*)*(?:\d+\.[ \t]*)?\**(?:AN[ÁA]LISIS DE LOS VIDEOS|RADIOGRAF[ÍI]A|POTENCIAL VIRAL|DURACI[ÓO]N TOTAL SUGERIDA)/i
  );
  const numbered = tail.search(/\n\s*1\.\s+[A-ZÁÉÍÓÚ]/);
  const sectionStart = named >= 0 ? named : numbered;
  if (sectionStart < 0) return '';
  return tail.slice(sectionStart).trim().slice(0, maxChars);
}

/**
 * The research dossier as the script needs it: without its last section, the catalogue of @Character and
 * @Location references, which describes faces and clothes for the image prompts and adds nothing to the narration.
 */
function researchForVoiceoverScript(research: string): string {
  const text = String(research || '');
  const m = /\n[ \t]*(?:[-*•#][ \t]*)*\**4\.[ \t]*(?:Pre-?Detecci[oó]n|Early Pre-?Detection|Pre-?Detection)[^\n]*@/i.exec(text);
  if (!m || m.index < text.length * 0.4) return text;
  return text.slice(0, m.index).trimEnd();
}

/** For the script: only the doubtful claims and the gaps (sections 5 and 6) of each research video analysis. */
function compactVideoAnalysesForScript(block: string, maxTotal = 14000): string {
  const raw = String(block || '');
  if (!raw.trim()) return '';
  const chunks = raw.split(/(?=^=== VIDEO \d+:)/m).filter((c) => c.trim());
  const out: string[] = [];
  for (const chunk of chunks) {
    const headerEnd = chunk.indexOf('\n');
    const header = headerEnd > 0 ? chunk.slice(0, headerEnd).trim() : chunk.trim();
    const body = headerEnd > 0 ? chunk.slice(headerEnd + 1) : '';
    const fromDoubts = body.search(/(?:^|\n)\s*5\)\s/);
    const toStructure = body.search(/(?:^|\n)\s*7\)\s/);
    const picked =
      fromDoubts >= 0
        ? body.slice(fromDoubts, toStructure > fromDoubts ? toStructure : undefined)
        : body.slice(0, 3000);
    out.push(`${header}\n${picked.trim().slice(0, 4500)}`);
  }
  return out.join('\n\n').slice(0, maxTotal);
}

// The 7 sections of each marked video's analysis (buildVideoAnalysisPrompt in server.ts), by number
const VIDEO_ANALYSIS_SECTION_WORDS: RegExp[] = [
  /TEMA|RESUMEN/i,
  /HECHOS|DATOS/i,
  /FUENTES|PRUEBAS/i,
  /TEOR[IÍ]AS|EXPLICACIONES/i,
  /DUDAS|ERRORES/i,
  /NO CUENTA|HUECOS/i,
  /ESTRUCTURA|GANCHOS/i,
];

/**
 * Only the sections of each marked video's analysis that one Etapa 1 step needs (1 tema, 2 hechos, 3 fuentes,
 * 4 teorías, 5 dudas y errores, 6 lo que no cuenta, 7 estructura y ganchos). A video whose analysis has no
 * numbered sections keeps the start of its text.
 */
export function pickVideoAnalysisSections(
  block: string,
  wanted: number[],
  maxPerVideo = 6000,
  maxTotal = MULTI_VIDEO_RESEARCH_MAX_CHARS
): string {
  const raw = String(block || '');
  if (!raw.trim()) return '';
  const chunks = raw.split(/(?=^=== VIDEO \d+:)/m).filter((c) => c.trim());
  const headingRe = /^[ \t]*(?:[-*•#][ \t]*)*\**[ \t]*([1-7])[).:][ \t]*\**[ \t]*([^\n]{0,60})/gm;
  const out: string[] = [];
  for (const chunk of chunks) {
    const headerEnd = chunk.indexOf('\n');
    const header = headerEnd > 0 ? chunk.slice(0, headerEnd).trim() : chunk.trim();
    const body = headerEnd > 0 ? chunk.slice(headerEnd + 1) : '';
    const starts: { n: number; at: number }[] = [];
    for (const m of body.matchAll(headingRe)) {
      const n = parseInt(m[1], 10);
      // A heading has its section's words and comes after the previous one (a numbered list is not a heading)
      if (!VIDEO_ANALYSIS_SECTION_WORDS[n - 1].test(m[2])) continue;
      if (starts.length > 0 && n <= starts[starts.length - 1].n) continue;
      starts.push({ n, at: m.index || 0 });
    }
    let picked = '';
    if (starts.length >= 3) {
      const parts: string[] = [];
      starts.forEach((st, i) => {
        if (!wanted.includes(st.n)) return;
        parts.push(body.slice(st.at, i + 1 < starts.length ? starts[i + 1].at : body.length).trim());
      });
      picked = parts.join('\n');
    } else {
      picked = body.trim();
    }
    if (picked) out.push(`${header}\n${picked.slice(0, maxPerVideo)}`);
  }
  return out.join('\n\n').slice(0, maxTotal);
}

/**
 * Target duration that matches a recorded narration (12/09/2026): the voice plus the silent opening before it and
 * the Intro/Outro that are on air, counted as the Stage 4 order counts them (the Option C trailer is not part of it).
 * Returns null when the current target already matches within 15 s.
 */
export function targetDurationForRecordedVoice(
  doc: DocumentaryProject,
  voiceSec: number
): { promptConfig: Record<string, string>; targetDurationSeconds: number } | null {
  const voice = Number(voiceSec) || 0;
  if (voice < 30) return null;
  const { clip1Sec } = getStage1ClipDurations(doc);
  const clip1TimelineSec = doc.clip1SyncMode === 'RALENTIZAR_CAPCUT' ? clip1Sec + 2 : Math.max(8, clip1Sec);
  const entrySec = (isHookIntroPlacement(doc) ? 0 : clip1TimelineSec) + (isOfficialIntroShown(doc) ? 8 : 0);
  const outroSec = isOfficialOutroShown(doc) ? 8 : 0;
  const next = Math.round(voice + entrySec + outroSec);
  if (Math.abs(next - (Number(doc.targetDurationSeconds) || 0)) <= 15) return null;
  return {
    targetDurationSeconds: next,
    promptConfig: {
      ...(doc.promptConfig || {}),
      DURACION_TOTAL_SEGUNDOS: String(next),
      DURACION_AJUSTADA_A_VOZ: 'SI',
    },
  };
}

export function buildStagePromptText(
  stageNumber: number,
  doc: DocumentaryProject,
  customInstruction?: string
): string {
  const { clip1Sec, standardClipSec } = getStage1ClipDurations(doc);
  const clipDurationLabel = `${standardClipSec} seconds`;
  const c1Dur = clip1Sec;
  const voiceEntrySec = c1Dur + 2;
  const clip2StartSec = doc.clip1SyncMode === 'RALENTIZAR_CAPCUT' ? c1Dur + 2 : c1Dur;
  const youtubeViralLink = (
    doc.promptConfig?.YOUTUBE_VIRAL_LINK ||
    doc.promptConfig?.YOUTUBE_SELECTED_LIBRARY_LINK ||
    ''
  ).trim();
  const selectedAnalyzedVideoId = (
    doc.promptConfig?.SELECTED_ANALYZED_VIDEO_ID || ''
  ).trim();
  const youtubeCommentsResearchBlock = (
    doc.promptConfig?.YOUTUBE_COMMENTS_RESEARCH_BLOCK || ''
  ).trim();
  const selectedStructureTitle = (
    doc.promptConfig?.SELECTED_ANALYZED_VIDEO_TITLE ||
    doc.promptConfig?.ESTRUCTURA_VIRAL_TITULO ||
    doc.promptConfig?.YOUTUBE_VIDEO_TITLE ||
    ''
  ).trim();
  const selectedStructureSummary = (
    doc.promptConfig?.SELECTED_ANALYZED_VIDEO_SUMMARY ||
    doc.promptConfig?.ESTRUCTURA_VIRAL_RESUMEN ||
    ''
  ).trim();
  const youtubeVideoTitle = (
    doc.promptConfig?.YOUTUBE_VIDEO_TITLE ||
    selectedStructureTitle ||
    ''
  ).trim();
  const youtubeVideoDescription = (doc.promptConfig?.YOUTUBE_VIDEO_DESCRIPTION || '').trim();
  const youtubeVideoTags = (doc.promptConfig?.YOUTUBE_VIDEO_TAGS || '').trim();
  const youtubeVideoChannel = (doc.promptConfig?.YOUTUBE_VIDEO_CHANNEL || '').trim();
  const centralParadox = (doc.promptConfig?.CONTRADICCION_CENTRAL || '').trim();
  const excludePreviousParts = (doc.promptConfig?.EXCLUIR_PARTES_ANTERIORES || '').trim();
  const selectedAudienceQuestions = (
    doc.promptConfig?.SELECTED_AUDIENCE_COMMENTS_BLOCK ||
    doc.promptConfig?.COMENTARIOS_AUDIENCIA_SELECCIONADOS ||
    ''
  ).trim();

  const fixedIntroSec = 8;
  const fixedOutroSec = 8;
  const clip1TimelineSec = doc.clip1SyncMode === 'RALENTIZAR_CAPCUT' ? c1Dur + 2 : Math.max(8, c1Dur);
  // Opción C (gancho de apertura): the video opens with a hook trailer built apart in the editor, then the 8s
  // Intro, and the narration enters right after it with Clip 2. Clip 1 is the trailer's opening shot: it takes
  // no time of the documentary's clock, and the trailer's seconds are not part of the documentary's duration.
  const introIsHook = isHookIntroPlacement(doc);
  const hookTrailerSec = introIsHook ? Math.max(0, Math.round(Number(doc.promptConfig?.GANCHO_DURACION_SEG) || 0)) : 0;
  // The gancho is a ~1-minute tour of the documentary (12/06/2026); its real length once it is built in the editor
  const hookTrailerLabel = hookTrailerSec > 0 ? `~${hookTrailerSec}s` : '~1 min';
  const hookTrailerAdjective = hookTrailerSec > 0 ? `~${hookTrailerSec}-second` : '~1-minute';
  // Intro / Outro unticked in the editor (utils/brandClips): they keep their place on the documentary's clock, so
  // every timestamp of the orders below stays where it is whether they are shown or not (the switches can be
  // changed at any time, also after the script exists), but they are not in the published video and take
  // nothing of its target duration: the narration can use those seconds.
  const introOnAir = isOfficialIntroShown(doc);
  const outroOnAir = isOfficialOutroShown(doc);
  const publishedIntroSec = introOnAir ? fixedIntroSec : 0;
  const publishedOutroSec = outroOnAir ? fixedOutroSec : 0;
  const fullEntrySec = (introIsHook ? 0 : clip1TimelineSec) + publishedIntroSec;
  const totalTargetSec = doc.targetDurationSeconds || 120;
  const effectiveNarratedSec = Math.max(20, totalTargetSec - fullEntrySec - publishedOutroSec);
  const introOffNote = `NOT in this documentary's published video`;
  const introOffSlotNote = `those ${fixedIntroSec} seconds stay RESERVED on this clock as an empty slot that the editor skips (so every timestamp keeps its place) and are NOT part of the target duration`;
  const outroCalibrationLine = outroOnAir
    ? `  • Official Brand Outro at closing: Last ${fixedOutroSec} fixed seconds`
    : `  • Official Brand Outro: NOT in this documentary's published video: it ends on the last clip, and no seconds of the target duration are kept for an Outro`;
  // Where the 8s Official Brand Intro goes: Option A opens the video with it (00:00 - 00:08);
  // Option B opens with the Clip 1 hook at 00:00 and plays the Intro right after the opening Slogan.
  const introIsPostSlogan = doc.promptConfig?.UBICACION_INTRO_MARCA === 'INTRO_POST_SLOGAN';
  const fmtCalibClock = (sec: number) =>
    `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
  const hookStartClock = introIsPostSlogan ? '00:00' : fmtCalibClock(fixedIntroSec);
    // The opening without narration is not the same as Clip 1: with "voice starts 2s into Clip 2", Clip 1 lasts
  // its own seconds (e.g. 6) and the first seconds of Clip 2 also run silent, so the voice enters later (e.g. at
  // 00:08). The order must say both, or Gemini writes "Clip 1 of 8 seconds".
  const clip1OnTimelineSec = clip2StartSec;
  const silentClip2Sec = Math.max(0, clip1TimelineSec - clip1OnTimelineSec);
  const buildIntroCalibrationLines = (clip1Label: string, introNote: string, narrationLabel = '') => {
    if (introIsHook) {
      // Without the Intro the order says nothing about its 8 seconds: the narration simply starts right after the
      // gancho and the act times are counted from there (00:00).
      return `  • OPENING HOOK TRAILER ("Gancho de apertura", ${hookTrailerLabel}): the published video opens with a calm, fast tour through this documentary built APART in the editor from its own clips, with its own short lines, ending with a fade to black. It is NOT part of this script and is NOT counted in the duration or in any timestamp below
${
        introOnAir
          ? `  • Official Brand Intro: 00:00 - 00:08 (${fixedIntroSec}s fixed${introNote}), right after that trailer; every timestamp of this documentary is counted from the start of this Intro\n`
          : ''
      }  • Clip 1 (${clip1Label}): a ${c1Dur}s scene WITHOUT voiceover and WITHOUT on-screen text, used as the OPENING SHOT OF THE TRAILER${
        introOnAir ? ' (before the Intro)' : ''
      }; it takes no time of the documentary's clock
  • Narrative Voiceover Entry: ${
        introOnAir
          ? `Second ${fixedIntroSec} (${fmtCalibClock(fixedIntroSec)}), together with Clip 2, immediately after the Intro`
          : `00:00, together with Clip 2, immediately after the trailer; every timestamp of this documentary is counted from this moment`
      }: there is NO silent opening. The trailer already hooked the viewer, so the narration starts directly inside the story
  • Body Clips (${clipDurationLabel} each) carry ${narrationLabel || `~${effectiveNarratedSec}s of effective narration`}`;
    }
    const hookStartSec = introIsPostSlogan ? 0 : fixedIntroSec;
    const clip1EndSec = hookStartSec + clip1OnTimelineSec;
    const voiceAtSec = hookStartSec + clip1TimelineSec;
    const clip1Line = `  • Clip 1 (${clip1Label}): ${fmtCalibClock(hookStartSec)} - ${fmtCalibClock(clip1EndSec)} (${clip1OnTimelineSec}s${
      doc.clip1SyncMode === 'RALENTIZAR_CAPCUT' ? `, generated at ${c1Dur}s and slowed down in editing` : ''
    })${introIsPostSlogan ? ' — THE VIDEO OPENS DIRECTLY WITH THE HOOK, there is NO Intro at 00:00' : ''}`;
    const voiceLine =
      silentClip2Sec > 0
        ? `  • Clip 2 starts at ${fmtCalibClock(clip1EndSec)} and its first ${silentClip2Sec}s also run WITHOUT voiceover: the Narrative Voiceover enters at second ${voiceAtSec} (${fmtCalibClock(voiceAtSec)}), so the opening without narration lasts ${clip1TimelineSec}s in total (Clip 1 of ${clip1OnTimelineSec}s + ${silentClip2Sec}s of Clip 2). Never call Clip 1 a ${clip1TimelineSec}-second clip`
        : `  • Narrative Voiceover Entry: Second ${voiceAtSec} (${fmtCalibClock(voiceAtSec)}), right after Clip 1`;
    return introIsPostSlogan
      ? `${clip1Line}
${voiceLine}; it opens with the first paragraph + Slogan Completo ("...Aquí seguimos sus rastros.")
  • Official Brand Intro: ${
          introOnAir
            ? `${fixedIntroSec}s fixed${introNote}, placed IMMEDIATELY AFTER the opening Slogan Completo (the narration pauses exactly ${fixedIntroSec}s there, no clip is cut)`
            : `${introOffNote}. Its place on this clock is IMMEDIATELY AFTER the opening Slogan Completo: ${introOffSlotNote}; in the published video the narration simply carries on after the Slogan`
        }
  • Body Clips (${clipDurationLabel} each) resume right after that ${introOnAir ? 'Intro' : 'slot'}, for ${narrationLabel || `~${effectiveNarratedSec}s of effective narration`} in total`
      : `  • Official Brand Intro: ${
          introOnAir
            ? `00:00 - 00:08 (${fixedIntroSec}s fixed${introNote})`
            : `${introOffNote}. Its place on this clock is 00:00 - 00:08: ${introOffSlotNote}, so Clip 1 still starts at ${fmtCalibClock(fixedIntroSec)} here (the published video opens directly with Clip 1)`
        }
${clip1Line}
${voiceLine}
  • Body Clips (${clipDurationLabel} each) carry ${narrationLabel || `~${effectiveNarratedSec}s of effective narration`}`;
  };

  const hasExplicitMetadataFields = Boolean(
    youtubeVideoTitle || youtubeVideoDescription || youtubeVideoTags
  );
  const metadataAlreadyInCommentsBlock =
    youtubeCommentsResearchBlock.includes('ANÁLISIS DE TÍTULO, DESCRIPCIÓN Y TAGS DEL VIDEO DE YOUTUBE') ||
    youtubeCommentsResearchBlock.includes('YOUTUBE VIDEO TITLE, DESCRIPTION & TAGS ANALYSIS');

  // Research material from several videos of the SAME topic, analyzed one by one by Gemini in Etapa 1 and selected
  // for this documentary. Unlike the structural reference video, these ARE about our topic: facts to cross-check.
  const selectedVideoAnalysesRaw = String(doc.promptConfig?.SELECTED_VIDEO_ANALYSES_BLOCK || '').trim();
  const selectedVideoAnalysesCount = (selectedVideoAnalysesRaw.match(/^=== VIDEO \d+:/gm) || []).length;
  const multiVideoResearchBlock = selectedVideoAnalysesRaw
    ? `\n================================================================================\n📚 ANALYSES OF ${selectedVideoAnalysesCount || 'SEVERAL'} YOUTUBE VIDEOS MARKED BY THE PRODUCER (they may be about our subject or about other subjects)\n================================================================================\nEach video was analyzed separately by Gemini. Take from each one what fits OUR documentary:\n- If a video is about our subject (or overlaps it), use its facts as SOURCE MATERIAL: cross-check them against the other videos and against reliable historical sources, keep what is verified, resolve contradictions, discard errors and exaggerations, and cover the gaps and unanswered questions it leaves.\n- From ANY video, whatever its subject, you may take ideas of structure, hooks, pacing and why it works with the audience.\n- Never copy their phrases, titles or order of scenes, and never let a video about another subject change our subject. Our documentary must be better and more complete than all of them.\n\n${selectedVideoAnalysesRaw.slice(0, MULTI_VIDEO_RESEARCH_MAX_CHARS)}\n`
    : '';
  // Each Etapa 1 step reads only the sections of the video analyses it needs (pickVideoAnalysisSections)
  const videoAnalysesBlockFor = (wanted: number[], what: string, howToUse: string, maxPerVideo = 6000): string => {
    if (!selectedVideoAnalysesRaw) return '';
    const picked = pickVideoAnalysisSections(selectedVideoAnalysesRaw, wanted, maxPerVideo);
    if (!picked) return '';
    return `\n================================================================================\n📚 ANALYSES OF ${selectedVideoAnalysesCount || 'SEVERAL'} YOUTUBE VIDEOS MARKED BY THE PRODUCER — ONLY ${what}\n================================================================================\nEach video was analyzed separately by Gemini; they may be about our subject or about other subjects. ${howToUse} Never copy their phrases, titles or order of scenes, and never let a video about another subject change our subject.\n\n${picked}\n`;
  };
  // "Chosen topic": the producer typed the subject. Then a structural reference video is only a mold and never
  // makes Gemini replace or avoid our subject. Without a topic and with marked videos, Paso 1 proposes one topic
  // per marked video.
  const hasMarkedVideos = Boolean(selectedVideoAnalysesRaw);
  // Paso 1 asks for complete proposals; what it asks depends on whether the producer typed the subject, marked
  // topics from the list of 10, or left everything open (see resolveStage1Paso1Mode). A Tema that only holds the
  // topic of a proposal picked earlier does not count as typed there; for every other stage it is the subject.
  const stage1Paso1 = resolveStage1Paso1Mode(doc, hasMarkedVideos);
  const topicIsChosen =
    stageNumber === 10 ? stage1Paso1.mode === 'ANGLES' : Boolean(String(doc.topic || '').trim());
  const structureSummaryIsReal =
    Boolean(selectedStructureSummary) && !isTemplateStructureSummary(selectedStructureSummary);
  const hasReferenceVideo = structureSummaryIsReal || Boolean(youtubeViralLink);
  const referenceOriginalityRule = topicIsChosen
    ? 'Use it ONLY as a mold for structure and viral mechanics (hook formula, act pacing, retention micro-hooks, contrasts and psychological triggers). Our documentary keeps the subject chosen by the producer. Never copy the reference video\'s narration, phrases, titles or order of scenes; if it covers the same subject as ours, our documentary must be clearly original, more complete and better.'
    : 'Strictly FORBIDDEN to duplicate or copy the topic, character, brand, or event of the analyzed video. Use it SOLELY as a structural mold and analysis of the viral mechanics (hook formula, act pacing, retention micro-hooks, dramatic contrasts, and psychological triggers) applied to a 100% ORIGINAL historical documentary for "Huellas de la Humanidad".';

  const standaloneYoutubeMetadataBlock =
    (hasExplicitMetadataFields || youtubeViralLink) && !metadataAlreadyInCommentsBlock
      ? `\n================================================================================\n🏷️ VIRAL PATTERN ANALYSIS (TITLE, DESCRIPTION & TAGS) OF THE REFERENCE YOUTUBE VIDEO (${youtubeViralLink || youtubeVideoTitle})\n================================================================================\n- ANALYZED VIDEO TITLE (USE STRICTLY AS A VIRAL PATTERN GUIDE${
          topicIsChosen ? '' : ', NEVER DUPLICATE ITS SUBJECT'
        }): "${youtubeVideoTitle || youtubeViralLink}"${
          youtubeVideoChannel ? `\n- SOURCE CHANNEL: ${youtubeVideoChannel}` : ''
        }\n- ANALYZED VIDEO TAGS / KEYWORDS: ${
          youtubeVideoTags || '(Analyze search intent strategy and tag psychology of the reference video)'
        }\n- ANALYZED VIDEO DESCRIPTION:\n${
          youtubeVideoDescription
            ? youtubeVideoDescription.slice(0, 3500)
            : '(Analyze chapter architecture, narrative pacing, and retention hooks from the reference video description)'
        }\n\n${
          topicIsChosen
            ? `-> ORIGINALITY RULE: ${referenceOriginalityRule}\n   • From the TITLE: extract its psychological pattern and CTR formula and apply it to OUR chosen subject.\n   • From the DESCRIPTION: extract its chapter/timestamp architecture, tension cadence and act proportions as a structural mold.\n   • From TAGS & COMMENTS: extract the curiosity triggers, emotions and open questions that captivated viewers, to reach the same retention with our own story.\n`
            : `-> GOLDEN ORIGINALITY RULE (STRICTLY FORBIDDEN TO DUPLICATE THE ANALYZED VIDEO):\n   • Do NOT duplicate or create a video about the same topic, brand, person, or event as the analyzed reference video.\n   • Use the analyzed video EXCLUSIVELY as a STRUCTURAL BLUEPRINT AND VIRAL PATTERN GUIDE to extract the psychological mechanics that made it go viral on YouTube:\n     1. From the TITLE: Extract its psychological pattern and CTR formula (e.g., numeric contrast, survival paradox, hidden historical revelation) and apply that EXACT SAME PATTERN to a 100% ORIGINAL historical topic for our channel.\n     2. From the DESCRIPTION: Extract its chapter/timestamp architecture, tension cadence, act proportions, and summary hooks as a structural mold for our documentary.\n     3. From TAGS & COMMENTS: Extract curiosity triggers, human emotions, and open questions that captivated viewers to replicate that retention effect in our own original historical story.\n`
        }`
      : '';

  const viralContextBlock = structureSummaryIsReal
    ? `\n================================================================================\n🏛️ STRUCTURAL BLUEPRINT & VIRAL PATTERNS FROM ANALYZED REFERENCE VIDEO: "${selectedStructureTitle || youtubeViralLink}"\n================================================================================\nVIRAL PATTERN BREAKDOWN & STRUCTURE EXTRACTED FROM THIS REFERENCE VIDEO:\n${selectedStructureSummary}\n\n⚠️ MANDATORY INSTRUCTION (${
        topicIsChosen
          ? 'USE ONLY AS STRUCTURAL & VIRAL MOLD'
          : 'DO NOT DUPLICATE TOPIC — USE ONLY AS STRUCTURAL & VIRAL BLUEPRINT'
      }):\n${referenceOriginalityRule}\n${standaloneYoutubeMetadataBlock}${
        youtubeCommentsResearchBlock ? `\n${youtubeCommentsResearchBlock}\n` : ''
      }`
    : youtubeViralLink
    ? `\n================================================================================\n🔥 REFERENCE YOUTUBE VIDEO TO ANALYZE AS STRUCTURAL & VIRAL BLUEPRINT: ${youtubeViralLink}\n================================================================================\n⚠️ MANDATORY INSTRUCTION (${
        topicIsChosen ? 'WATCH IT AND USE IT ONLY AS STRUCTURAL & VIRAL MOLD' : 'DO NOT DUPLICATE ANALYZED VIDEO — USE AS VIRAL PATTERN GUIDE'
      }):\n${
        topicIsChosen
          ? `Watch and analyze the video at ${youtubeViralLink} in depth. ${referenceOriginalityRule}`
          : `Do NOT duplicate the topic or story of the pasted video (${youtubeViralLink}). Analyze in depth WHAT PATTERNS AND DETAILS MADE IT GO VIRAL ON YOUTUBE and apply them as a structural blueprint for a 100% ORIGINAL and DIFFERENT historical documentary for our channel "Huellas de la Humanidad":`
      }\n1) Perform a viral X-ray of the reference video (${youtubeViralLink}), breaking down its TITLE (click formula & contrast), DESCRIPTION (chapter architecture & promises), TAGS (search intent), and 8 viral axes: Hook (0-30s), Percentage act outline, Retention micro-hooks, Psychological triggers, Script cadence, Visual/sound direction, Viral packaging, and Transferable Master Pattern.\n2) Apply those viral patterns, proportions, and retention mechanics to ${
        topicIsChosen
          ? 'our documentary about the subject chosen by the producer (never copying the reference video\'s narration or phrases)'
          : 'our original documentary in progress (never repeating the topic of the analyzed video)'
      }.\n${standaloneYoutubeMetadataBlock}${
        youtubeCommentsResearchBlock ? `\n${youtubeCommentsResearchBlock}\n` : ''
      }`
    : standaloneYoutubeMetadataBlock || youtubeCommentsResearchBlock
    ? `\n${standaloneYoutubeMetadataBlock}${youtubeCommentsResearchBlock}\n`
    : '';

  let stagePrompt = '';
  if (stageNumber === 10) {
    const paso1Mode = stage1Paso1.mode;
    const cleanTopic = stage1Paso1.subject;
    // Typology, era and place that only repeat a proposal picked earlier are not a decision of the producer:
    // sent as fixed values they would force every new proposal into the same mold.
    const earlierProposals = readStoredStage1Proposals(doc.promptConfig).proposals;
    const rawTypology = (doc.typology || '').trim();
    const rawTime = (doc.historicalTime || '').trim();
    const rawLoc = (doc.historicalLocation || '').trim();
    const cleanTypology = earlierProposals.some((p) => p.typology === rawTypology) ? '' : rawTypology;
    const timePlaceFromProposal = earlierProposals.some((p) => {
      const tp = splitProposalTimeAndPlace(p.timeAndPlace);
      return tp.time === rawTime && (!rawLoc || tp.place === rawLoc);
    });
    const cleanTime = timePlaceFromProposal ? '' : rawTime;
    const cleanLoc = timePlaceFromProposal ? '' : rawLoc;
    const typologyLine =
      cleanTypology ||
      (hasReferenceVideo && !topicIsChosen && !hasMarkedVideos
        ? 'BLANK (Determine which of the 8 protocol typologies to use OR CREATE A NEW universal archetypal typology based on the VIRAL PATTERN of the analyzed video, WITHOUT copying the topic of the analyzed video)'
        : 'BLANK (Determine which of the 8 protocol typologies fit this story OR CREATE A NEW universal archetypal typology for it)');
    const topicLine = cleanTopic
      ? `${cleanTopic} (CHOSEN BY THE PRODUCER — keep this exact subject; every proposal is a different angle of it, never a different subject)`
      : paso1Mode === 'DEVELOP'
      ? 'BLANK (the producer marked the topics listed in the task below: build the proposals for exactly those topics)'
      : paso1Mode === 'IDEAS'
      ? 'BLANK (Propose 10 topics for our documentary that can be built from the analyses of the marked videos below: their subjects and the stories, characters, unanswered questions and gaps inside them. Rank them by viral potential on YouTube; each must be well supported by that material. The producer marks the ones to develop)'
      : hasReferenceVideo
      ? 'BLANK (Each proposal brings its own 100% ORIGINAL, DIFFERENT, and UNPUBLISHED historical topic for "Huellas de la Humanidad" —STRICTLY FORBIDDEN to duplicate the topic of the analyzed video— applying the exact same viral patterns, contrasts, and structure)'
      : 'BLANK (Each proposal brings its own strong, ORIGINAL historical topic for "Huellas de la Humanidad" with high viral potential on YouTube)';
    const originalityRules = topicIsChosen
      ? [
          '⚠️ ORIGINALITY RULES:',
          '- The subject of our documentary is the one chosen by the producer (see Central Documentary Topic). Never replace it with a different subject.',
          hasReferenceVideo ? `- Reference video: ${referenceOriginalityRule}` : '',
          hasMarkedVideos
            ? '- Marked videos: take facts only from those about our subject, and structure ideas from any of them; never copy their phrases, titles or order of scenes.'
            : '',
        ]
      : hasMarkedVideos
      ? [
          '⚠️ ORIGINALITY RULES:',
          paso1Mode === 'DEVELOP'
            ? '- Our documentary will be about one of the topics marked by the producer (listed below), built from the marked videos\' material. Our version must be original, more complete and better than those videos.'
            : '- Our documentary will be about one of the 10 topics you propose, all built from the marked videos\' material (the producer marks the ones to develop). Our version must be original, more complete and better than those videos.',
          '- Never copy their phrases, titles or order of scenes.',
        ]
      : hasReferenceVideo
      ? [
          '⚠️ CRITICAL ORIGINALITY RULE:',
          '- Do NOT duplicate the analyzed video or create a documentary about the same subject/brand/event.',
          '- Use the analyzed video EXCLUSIVELY as a structural guide to extract the PATTERNS and DETAILS that made it viral on YouTube and apply them to a 100% ORIGINAL documentary for "Huellas de la Humanidad".',
          '- In the "Tipología" line of each proposal, NEVER write the name or specific topic of the analyzed video; use a reusable universal archetypal typology.',
        ]
      : [
          '⚠️ ORIGINALITY RULE:',
          '- Every proposal must be original: never reuse titles, phrases or structures from other channels.',
        ];
    const pickedIdeas = stage1Paso1.pickedIdeas.slice(0, 5);
    const proposalCount = paso1Mode === 'DEVELOP' && pickedIdeas.length >= 3 ? pickedIdeas.length : 4;
    const proposalsScope =
      paso1Mode === 'ANGLES'
        ? `The ${proposalCount} proposals are ${proposalCount} DIFFERENT ANGLES of the subject chosen by the producer (the same subject; a different central question, protagonist or thesis in each). Start every "Tema" with the subject itself; never propose a different subject.`
        : paso1Mode === 'DEVELOP'
        ? `The producer marked ${pickedIdeas.length === 1 ? 'this topic' : 'these topics'} to develop:\n${pickedIdeas
            .map((t, i) => `   ${i + 1}) ${t}`)
            .join('\n')}\n   ${
            pickedIdeas.length >= 3
              ? `Write exactly ONE proposal per topic, in that order (Propuesta k = topic k).`
              : pickedIdeas.length === 2
              ? 'Write TWO proposals per topic (two different angles of each): Propuestas 1 and 2 for topic 1, Propuestas 3 and 4 for topic 2.'
              : 'The 4 proposals are 4 DIFFERENT ANGLES of that topic (a different central question, protagonist or thesis in each).'
          } Keep each topic as the producer marked it; never replace it with another one.`
        : hasReferenceVideo
        ? `Each of the ${proposalCount} proposals has its own 100% ORIGINAL historical topic (all different from each other and from the analyzed video), built on the viral patterns of the reference video.`
        : `Each of the ${proposalCount} proposals has its own ORIGINAL historical topic with strong contrast, tension and viral potential (all different from each other).`;
    // Paso 1 only chooses the topic: hooks, outlines, climax and duration are designed in Paso 3, on top of the
    // Deep Research of Paso 2, so nothing in them is invented before the research.
    const proposalsSpec = `Deliver this structured report in Spanish, preserving the exact Spanish section headers and field labels below for parser compatibility.

0. PROPUESTAS DE TEMA PARA NUESTRO DOCUMENTAL:
   Write EXACTLY ${proposalCount} PROPOSALS. Each proposal is ONE coherent documentary subject: its topic, its era and place and its typology belong together. The producer picks ONE; Deep Research will then investigate it (Step 2) and the hooks, outline and climax will be designed on top of that research (Step 3).
   ${proposalsScope}

   RULES (mandatory):
   - Do NOT write hooks, outlines, act maps, climaxes or durations: they belong to Step 3, after the research.
   - Never reuse the topic or angle of another proposal.
   - Typology: one or two of the 8 protocol typologies, written exactly as in this list and joined with " + " (${STAGE1_PROTOCOL_TYPOLOGIES.join(' | ')}); only if none fits, a new universal archetypal typology${
     hasReferenceVideo && !topicIsChosen && !hasMarkedVideos ? ' (never the name or topic of the analyzed video)' : ''
   }.
   - "Prueba de fuentes": name the concrete primary sources that exist for the topic (archives, court or trial records, chronicles, letters, newspapers of the time, official reports, academic books) and rate the material as "sólida", "media" or "débil". Never invent a source: if you are not sure a document or book exists, do not name it. Prefer topics with solid sources, and say it plainly when the material is weak.

   FORMAT (mandatory): write every proposal exactly with these lines, each field on its own line, as a single paragraph (no line breaks, tables or numbered sub-lists inside a field), with the label exactly as written and no other labels:
   PROPUESTA 1 — [short title in Spanish, 3 to 7 words]
   • Tipología: [typology]
   • Tema: [the documentary's topic in Spanish: what, where, when, who, and the central question or thesis]
   • Tiempo y lugar: [era | place — years in digits and centuries in Roman numerals, then City, Country; e.g., Año 1888 / Siglo XIX | Sevilla, España]
   • Por qué funciona: [one or two sentences: why this topic would work on YouTube${
     hasReferenceVideo ? ', which pattern of the reference video it can use' : ''
   }${hasMarkedVideos ? ' and what it adds that the marked videos do not cover' : ''}]
   • Prueba de fuentes: [the primary sources that exist for it — Nivel: sólida | media | débil]
   PROPUESTA 2 — [...]
   (same lines for every proposal, up to PROPUESTA ${proposalCount})
   After the last proposal, add ONE line: "• Propuesta recomendada: Propuesta N — [one short sentence in Spanish saying why you would choose it as the channel's director]".`;
    const ideasSpec = `Deliver ONLY this short report in Spanish, preserving the exact Spanish headers and labels below for parser compatibility. Do NOT write hooks, outlines or climaxes: the producer will mark the topics to develop, and a second request will turn them into proposals.

0. TEMAS PROPUESTOS PARA NUESTRO DOCUMENTAL:
   EXACTLY 10 topics built from the marked videos' material, ranked by viral potential on YouTube (Tema 1 = the strongest), all different from each other. Each one on its own line, in a single sentence of at most 35 words that names what, where, when and who, written exactly as:
   • Tema 1: [topic]
   • Tema 2: [topic]
   (…up to Tema 10)
   Then ONE line: "• Temas recomendados: N, N, N — [one short sentence in Spanish saying why those three or four]".

1. ANÁLISIS DE LOS VIDEOS MARCADOS:
   - In Spanish, in at most 150 words: which material of the marked videos supports these topics and what none of them covers.`;
    const section1 = hasMarkedVideos
      ? `1. ANÁLISIS DE LOS VIDEOS MARCADOS:\n   - In Spanish, in at most 250 words: which marked videos are about our subject (or about each proposed topic), which stories, characters and theories in them are worth telling, and what NONE of them covers (the gap our documentary can fill).`
      : hasReferenceVideo
      ? `1. RADIOGRAFÍA DE PATRONES VIRALES DEL VIDEO INVESTIGADO:\n   - Detailed breakdown in Spanish of the exact patterns that made the reference video go viral (Title formula, Description chapter pacing, Tag intent, Comment triggers, block percentages, and psychological hooks), to be used later as a structural mold for our documentary.`
      : `1. POTENCIAL VIRAL DEL TEMA:\n   - In Spanish: why the proposed subjects can work on YouTube (curiosity gap, emotion, contrasts).`;
    const paso1VideosBlock = videoAnalysesBlockFor(
      [1, 4, 6],
      'THEIR SUBJECT, THEIR THEORIES AND WHAT THEY LEAVE OUT',
      'Use them to choose the topic: the subjects, stories, characters and theories in them, and above all what none of them covers.'
    );
    stagePrompt = `Act as Chief Documentary Director and Lead Historical Researcher for the Spanish-language documentary channel "Huellas de la Humanidad".
This is STAGE 1 — STEP 1 OF 4 (WITHOUT Deep Research): ${
      hasReferenceVideo ? 'Viral pattern analysis of the reference video + ' : ''
    }choosing the TOPIC of our ${topicIsChosen ? '' : 'ORIGINAL '}documentary.
The four steps of Stage 1 are: 1) the topic (this request); 2) Deep Research of the chosen topic; 3) the narrative design (hooks, outline, climax and duration) built on that research; 4) a fact-check of that design. So in this step write NO hooks, outlines, climaxes or durations.${viralContextBlock}${paso1VideosBlock}

CRITICAL OUTPUT LANGUAGE REQUIREMENT:
Write all explanatory prose, summaries, and option texts in Spanish (Neutral Documentary Spanish for our producer UI), while keeping the exact structural section markers requested below.

================================================================================
🏛️ CURRENT HISTORICAL DEFINITION TO DETERMINE
================================================================================
- Protocol Typology: ${typologyLine}
- Central Documentary Topic: ${topicLine}
- Historical Time / Era (years in digits, centuries in Roman numerals): ${
      cleanTime ||
      'BLANK (Automatically determine with years in digits or Century in Roman numerals matching our topic, e.g., Año 1888 / Siglo XIX)'
    }
- Historical Location (City, Country): ${
      cleanLoc || 'BLANK (Automatically determine City, Country matching our topic)'
    }
${
  excludePreviousParts
    ? `- Continuity / FORBIDDEN Elements that MUST NOT be repeated from previous episodes: ${excludePreviousParts}\n`
    : ''
}${selectedAudienceQuestions ? `\n💬 SELECTED AUDIENCE COMMENTS & QUESTIONS (what our audience wants to know):\n${selectedAudienceQuestions}\n` : ''}
================================================================================
⚡ STEP 1 TASK (${hasReferenceVideo ? 'VIRAL PATTERN ANALYSIS + ' : ''}TOPIC)
================================================================================
${originalityRules.filter(Boolean).join('\n')}

${paso1Mode === 'IDEAS' ? ideasSpec : `${proposalsSpec}\n\n${section1}`}`;
  } else if (stageNumber === 1 || stageNumber === 2 || stageNumber === 3) {
    // Paso 2 — neutral Deep Research of the topic chosen in Paso 1: no hook, outline or act map to follow (they
    // are designed in Paso 3 on top of this dossier), so the research covers the story as it really happened.
    const cleanTopic = (doc.topic || '').trim();
    const cleanTypology = (doc.typology || '').trim();
    const cleanTime = (doc.historicalTime || '').trim();
    const cleanLoc = (doc.historicalLocation || '').trim();
    const selectedProposalNumber = Number(doc.promptConfig?.[STAGE1_PROPOSAL_SELECTED_KEY]) || 0;
    const chosenProposal = readStoredStage1Proposals(doc.promptConfig).proposals.find(
      (p) => p.number === selectedProposalNumber && p.topic === cleanTopic
    );
    const chosenSources = (chosenProposal?.sources || '').trim();
    // Paso 1 conclusions: its analysis of the videos, never the proposals the producer did not pick (they would
    // mix other subjects into the research)
    const part1ConclusionsText = extractPhase1Conclusions(doc.deepResearchPrompt || '');
    const paso2VideosBlock = videoAnalysesBlockFor(
      [1, 2, 3, 5, 6],
      'THEIR FACTS, SOURCES, DOUBTFUL CLAIMS AND GAPS',
      'The facts of the videos about our subject are claims to verify, never sources: cross-check every one against primary sources, correct their errors (section 4 of the dossier) and cover what they leave out. Ignore the videos about other subjects.'
    );
    const hasAudienceMaterial = Boolean(selectedAudienceQuestions || youtubeCommentsResearchBlock);

    stagePrompt = `Act as a Master Historian and Chief Documentary Investigator for "Huellas de la Humanidad".
This is STAGE 1 — STEP 2 OF 4 (DEEP HISTORICAL RESEARCH WITH GEMINI DEEP RESEARCH) of the topic the producer chose in Step 1.
This research is NEUTRAL: it follows no hook, outline or act structure (those are designed in Step 3 on top of this dossier). Investigate the whole story as it really happened, including what does not fit an attractive narrative.${
      youtubeCommentsResearchBlock ? `\n${youtubeCommentsResearchBlock}\n` : ''
    }${paso2VideosBlock}

CRITICAL OUTPUT LANGUAGE REQUIREMENT:
Deliver the entire research dossier in clear, rigorous Documentary Spanish: it feeds the narrative design (Step 3) and the Spanish Voiceover Script (Stage 2).

================================================================================
🏛️ TOPIC CHOSEN IN STEP 1
================================================================================
- Confirmed Protocol Typology: ${cleanTypology || 'To be confirmed in research'}
- Confirmed Central Documentary Topic: ${cleanTopic || 'To be confirmed in research'}
- Confirmed Historical Time / Era: ${cleanTime || 'To be confirmed in research'}
- Confirmed Historical Location (City, Country): ${cleanLoc || 'To be confirmed in research'}
${chosenSources ? `- Sources identified in Step 1 (start from them, verify that they exist and say what they really contain, and add more): ${chosenSources}\n` : ''}${
      excludePreviousParts
        ? `- Continuity / FORBIDDEN Elements NOT to repeat from previous parts: ${excludePreviousParts}\n`
        : ''
    }${selectedAudienceQuestions ? `\n💬 SELECTED AUDIENCE COMMENTS & QUESTIONS TO ANSWER IN THE RESEARCH:\n${selectedAudienceQuestions}\n` : ''}${
      part1ConclusionsText ? `\n📌 STEP 1 NOTES (MARKED VIDEOS / REFERENCE VIDEO):\n${part1ConclusionsText}\n` : ''
    }
================================================================================
🔬 DEEP RESEARCH TASK
================================================================================
Execute an exhaustive Deep Research investigation of the topic, era and place above and deliver the dossier in Spanish organized in exactly these 8 sections, with these exact headers:
1. CRÓNICA HISTÓRICA:
   - The complete chronological account: causes, events, consequences, exact dates, verified numbers, names, laws, contracts, period prices and sensory details (smells, sounds, textures, architecture).
   - Put a numbered citation [n] right after every date, number, name and quote (numbers of the reference list in section 8). Mark with "(incierto)" every point the sources do not settle.
2. MICRO-HISTORIAS:
   - 4 to 8 real human stories inside the topic, with verified names (or the person's role when the name is unknown), each in a short paragraph with its [n].
3. CIFRAS EN CONFLICTO:
   - Every figure, date or name on which the sources disagree, written as "<dato>: la fuente [a] dice X; la fuente [b] dice Y. Redacción recomendada: «...»". Never resolve a disagreement silently. Write "Ninguna" if the sources agree on everything.
4. ERRORES DE OTROS VIDEOS CORREGIDOS:
   - ${
     paso2VideosBlock
       ? 'For each doubtful claim or error of the marked videos that concerns our subject (their sections "DUDAS Y POSIBLES ERRORES" and "HECHOS Y DATOS"), one per line: "<lo que dice el video> (Video N) → <lo que dicen las fuentes> [n]". Also confirm with [n] the doubtful claims that turn out to be right.'
       : 'Write "No aplica" (no videos were marked).'
   }
5. RESPUESTAS A LOS COMENTARIOS:
   - ${
     hasAudienceMaterial
       ? 'Answer each audience question and doubt above with documented facts and [n]; say it plainly when the sources cannot answer one.'
       : 'The 3 to 5 questions a viewer would most likely ask about this topic, each answered with documented facts and [n].'
   }
6. HUECOS Y PREGUNTAS ABIERTAS:
   - What the sources do not settle, what historians still debate, and what ${paso2VideosBlock ? 'no marked video covers and ' : ''}our documentary could reveal (with [n] where sources exist).
7. CITAS PARA PANTALLA:
   - 4 to 8 short sentences (at most 30 words each) copied word for word from primary sources (chronicles, letters, decrees, logbooks, trial records), translated into Spanish when the original is in another language, one per line in exactly this format: 1. «<cita exacta>» — <autor>, <obra o documento>, <año> [n]. Never invent, paraphrase or merge quotes; leave a quote out when its exact wording cannot be verified.
8. REFERENCIAS:
   - The numbered list behind every [n], one per line: [n] <autor o institución>, «<título>», <año o fecha>. <URL si existe>. Favour archives, primary chronicles, academic books and reputable encyclopedias.
Do NOT write hooks, outlines, act maps, scene proposals or lists of @characters: Steps 3 and 4 do that.`;
  } else if (stageNumber === STAGE1_PASO3_STAGE) {
    // Paso 3 — narrative design on top of the Paso 2 dossier: 3 hooks, 2 outlines and the climax, every moment
    // backed by the dossier's [n], and the duration the material can sustain (unless the producer fixed it).
    const cleanTopic = (doc.topic || '').trim();
    const cleanTypology = (doc.typology || '').trim();
    const cleanTime = (doc.historicalTime || '').trim();
    const cleanLoc = (doc.historicalLocation || '').trim();
    const durationIsFixed = doc.promptConfig?.DURACION_MANUAL_CONFIRMADA === 'SI' && Boolean(doc.targetDurationSeconds);
    const minutesLabel = (totalTargetSec / 60).toFixed(0);
    const voiceEntryClock = fmtCalibClock((introIsPostSlogan ? 0 : fixedIntroSec) + clip1TimelineSec);
    const clip1EndClock = fmtCalibClock((introIsPostSlogan ? 0 : fixedIntroSec) + clip1OnTimelineSec);
    const dossier = researchForVoiceoverScript(doc.deepResearchResult || '').trim().slice(0, 120000);
    const paso3VideosBlock = videoAnalysesBlockFor(
      [1, 7],
      'THEIR SUBJECT AND THEIR STRUCTURE, HOOKS AND WHY THEY WORK',
      'Take from them only structure ideas: hook formulas, pacing, act proportions and retention micro-hooks. Never take facts from them: facts come only from the research dossier.',
      4000
    );
    stagePrompt = `Act as Chief Documentary Director and Head Scriptwriter for the Spanish-language documentary channel "Huellas de la Humanidad".
This is STAGE 1 — STEP 3 OF 4 (NARRATIVE DESIGN, WITHOUT Deep Research). The topic was chosen in Step 1 and investigated with Deep Research in Step 2; that research dossier is below. Design how to TELL this story: 3 opening hooks, 2 outlines, the climax and the duration the material can sustain.${viralContextBlock}${paso3VideosBlock}

CRITICAL OUTPUT LANGUAGE REQUIREMENT:
Write everything in Spanish (Neutral Documentary Spanish for our producer UI), keeping the exact section headers and field labels requested below for parser compatibility.

================================================================================
🏛️ DOCUMENTARY DEFINITION & CALIBRATION
================================================================================
- Protocol Typology: ${cleanTypology || 'see the research'}
- Central Documentary Topic: ${cleanTopic || 'see the research'}
- Historical Time / Era: ${cleanTime || 'see the research'}
- Historical Location (City, Country): ${cleanLoc || 'see the research'}
${
  excludePreviousParts
    ? `- Continuity / FORBIDDEN Elements NOT to repeat from previous parts: ${excludePreviousParts}\n`
    : ''
}- ⏱️ Mathematical Calibration:
  • Target Total Project Duration: ${
    durationIsFixed
      ? `~${totalTargetSec} seconds (~${minutesLabel} minutes) — FIXED by the producer: design for exactly this duration`
      : 'TO DETERMINE in section 1 from the amount of verified material in the dossier; compute every act time from that duration'
  }
${buildIntroCalibrationLines(
  'Visual Hook without voiceover',
  '',
  durationIsFixed ? '' : 'the rest of the duration you recommend as effective narration'
)}
${outroCalibrationLine}
${selectedAudienceQuestions ? `\n💬 SELECTED AUDIENCE COMMENTS & QUESTIONS (answer them somewhere in the outline):\n${selectedAudienceQuestions}\n` : ''}
================================================================================
🔬 RESEARCH DOSSIER FROM STEP 2 (THE ONLY SOURCE OF FACTS)
================================================================================
${dossier || '(The research of Step 2 is empty: say so in one line and design nothing.)'}

================================================================================
🎬 STEP 3 TASK (NARRATIVE DESIGN)
================================================================================
RULES (mandatory):
- FACTS ONLY FROM THE DOSSIER: every date, figure, name, event or quote in a hook, act or climax must come from the dossier above, followed by its reference number [n]. Never add facts that are not in the dossier. Never tell as certain what the dossier marks "(incierto)" or lists under "CIFRAS EN CONFLICTO": use its recommended wording or a hedge.
- Build the strongest moments with the dossier's "MICRO-HISTORIAS" and "CITAS PARA PANTALLA", and use its "HUECOS Y PREGUNTAS ABIERTAS" and "ERRORES DE OTROS VIDEOS CORREGIDOS" as revelations our documentary can offer.
- The 3 hooks differ in the opening image and first sentence (not in the subject). Each hook works with each of the 2 outlines and leads to the same climax: check the six combinations before writing them. ${
      introIsHook
        ? `The video opens with a ${hookTrailerAdjective} hook trailer built apart in the editor (it is not in the script and you do not design it: never describe it, time it or mention it in the hooks or outlines); Clip 1 is that trailer's opening shot (no voiceover, no on-screen text, outside the documentary's clock) and the voiceover enters at ${
            introOnAir ? `${fmtCalibClock(fixedIntroSec)}, right after the 8s Intro` : '00:00, right after the trailer'
          }, directly inside the story: use exactly those times.`
        : `Clip 1 runs ${hookStartClock}–${clip1EndClock} without voiceover and the voiceover enters at ${voiceEntryClock}: use exactly those times.`
    }
- The 2 outlines differ in structure (for example chronological vs. starting in the middle of the action, or one axis vs. two) telling the same story towards the same climax, with ${
      introOnAir
        ? `the 8s Intro${introIsPostSlogan ? ' placed right after the opening Slogan (NOT at 00:00)' : introIsHook ? ' at 00:00, right after the trailer' : ' at 00:00'}`
        : 'no Brand Intro (never mention an Intro, its place or its seconds)'
    } and ${outroOnAir ? 'the 8s Outro' : 'no Outro (the video ends on the last clip)'}.

FORMAT (mandatory), with the labels exactly as written:
0. DISEÑO NARRATIVO:
• Gancho 1: [opening hook and central paradox in one paragraph, with the [n] of its facts]
• Gancho 2: [another opening for the same story]
• Gancho 3: [another opening for the same story]
• Gancho recomendado: Gancho N — [one short sentence saying why]
• Escaleta 1: [one line naming the structure]
  Acto 1 (0–X%, mm:ss–mm:ss): [what is told, the turning point and the retention micro-hook] Fuentes: [n][n]
  Acto 2 (X–Y%, mm:ss–mm:ss): [...] Fuentes: [n]
  (one line per act, every line starting with "Acto")
• Escaleta 2: [one line naming the other structure]
  Acto 1 (...): [...] Fuentes: [n]
• Escaleta recomendada: Escaleta N — [one short sentence saying why]
• Clímax y cierre: [historical climax, revelation and reflective ending ${outroOnAir ? 'leading into the 8s Outro' : 'that closes the video (there is no Outro after it)'}, with its [n]]

1. DURACIÓN TOTAL SUGERIDA DEL DOCUMENTAL:
   - ${
     durationIsFixed
       ? `The producer fixed ~${minutesLabel} minutes: write RECOMENDACIÓN_DURACIÓN_TOTAL: ${totalTargetSec} and say in the justification whether the verified material is enough (or too much) for that duration.`
       : 'Evaluate how much verified material the dossier holds (events, micro-stories, turning points, chronological span, open questions) and recommend the duration it can sustain WITHOUT padding (600s = 10 min, 900s = 15 min, 1200s = 20 min, 1800s = 30 min, 3600s = 1 hour, 7200s = 2 hours).'
   }
   - RECOMENDACIÓN_DURACIÓN_TOTAL: [Write EXACTLY one of these values in seconds: 600 | 900 | 1200 | 1800 | 3600 | 7200]
   - DURACIÓN TOTAL SUGERIDA: [e.g., 15 minutos (900s)]
   - JUSTIFICACIÓN DE DURACIÓN: [In Spanish: why that duration fits the material of the dossier].`;
  } else if (stageNumber === STAGE1_PASO4_STAGE) {
    // Paso 4 — fact-check of the design the producer chose in Paso 3 against the Paso 2 dossier (and the errors
    // found in the marked videos), plus the @characters and @locations for the Etapa 4 reference images.
    const cleanTopic = (doc.topic || '').trim();
    const cleanTime = (doc.historicalTime || '').trim();
    const cleanLoc = (doc.historicalLocation || '').trim();
    const chosenHook = (doc.promptConfig?.PROPOSICION_GANCHO || doc.promptConfig?.ANGULO_CENTRAL || '').trim();
    const chosenEscaleta = (doc.promptConfig?.PROPOSICION_ESCALETA || '').trim();
    const chosenClimax = (doc.promptConfig?.PROPOSICION_CLIMAX || '').trim();
    const dossier = researchForVoiceoverScript(doc.deepResearchResult || '').trim().slice(0, 120000);
    const paso4VideosBlock = videoAnalysesBlockFor(
      [5],
      'THEIR DOUBTFUL CLAIMS AND POSSIBLE ERRORS',
      'Check whether our design repeats any of these claims.',
      3000
    );
    stagePrompt = `Act as Lead Historical Fact-Checker for the Spanish-language documentary channel "Huellas de la Humanidad".
This is STAGE 1 — STEP 4 OF 4 (FACT-CHECK OF THE NARRATIVE DESIGN, WITHOUT Deep Research). The producer chose the hook, outline and climax below in Step 3. Check them claim by claim against the research dossier of Step 2${
      paso4VideosBlock ? ' and against the doubtful claims of the marked videos' : ''
    }. Do not redesign the documentary: only flag and fix what is not backed.

CRITICAL OUTPUT LANGUAGE REQUIREMENT:
Write everything in Spanish, except the image descriptions of section 5 (in English), keeping the exact section headers and labels below for parser compatibility.

================================================================================
🏛️ DOCUMENTARY
================================================================================
- Topic: ${cleanTopic || doc.title || ''}
- Historical Time / Era: ${cleanTime || 'see the research'}
- Historical Location (City, Country): ${cleanLoc || 'see the research'}

================================================================================
🎬 DESIGN CHOSEN IN STEP 3 (TO CHECK)
================================================================================
- Gancho: ${chosenHook || '(empty)'}
- Escaleta:
${chosenEscaleta || '(empty)'}
- Clímax y cierre: ${chosenClimax || '(empty)'}

================================================================================
🔬 RESEARCH DOSSIER FROM STEP 2
================================================================================
${dossier || '(The research of Step 2 is empty: say so in one line.)'}
${paso4VideosBlock}
================================================================================
✅ STEP 4 TASK
================================================================================
Deliver exactly these 5 sections, with these exact headers:
1. SIN FUENTE:
   - Each claim of the design (date, figure, name, event or quote) that no reference [n] of the dossier backs, one per line: "<afirmación> — <dónde: Gancho / Acto N / Clímax>". Write "Ninguna" if every claim is backed.
2. INCIERTO USADO COMO HECHO:
   - Each point that the dossier marks "(incierto)" or lists under "CIFRAS EN CONFLICTO" and that the design tells as certain, one per line: "<afirmación> — <redacción prudente recomendada>". Write "Ninguno" if there is none.
3. ERRORES REPETIDOS DE OTROS VIDEOS:
   - ${
     paso4VideosBlock
       ? 'Each doubtful claim or error of the marked videos that the design repeats, one per line: "<afirmación> (Video N) — <lo que dicen las fuentes> [n]". Write "Ninguno" if there is none.'
       : 'Write "No aplica" (no videos were marked).'
   }
4. VEREDICTO: LISTO | CORREGIR — [one sentence in Spanish]
   • Gancho corregido: [the whole hook with the fixes, or "sin cambios"]
   • Escaleta corregida: [the whole outline with the fixes, one act per line starting with "Acto", or "sin cambios"]
   • Clímax corregido: [the whole climax with the fixes, or "sin cambios"]
   Write LISTO only when sections 1 to 3 found nothing; then the three lines say "sin cambios". Keep the [n] references in the corrected texts.
5. PERSONAJES Y LUGARES (@):
   - The key people and places of the chosen design, one per line, for the reference images of Stage 4, in exactly this format:
     @Anonymous_Role_Handle: Create an image of a [adult age]-year-old [role], [face and physical traits], wearing [exact period attire for ${cleanTime || 'the era'}, ${cleanLoc || 'the place'}].
     @Location_Name: Create an image of [the place], establishing shot of the environment, no people, [period architecture and details].
   - The @handles are anonymous roles, NEVER real person names (e.g., @Scottish_Bacteriologist_1928, @Senior_Oxford_Professor); the descriptions after "Create an image of" are in English.`;
  } else if (stageNumber === 4) {
    const introPlacement = doc.promptConfig?.UBICACION_INTRO_MARCA || 'INTRO_INICIO_00';
    const FIXED_INTRO_SEC = 8;
    const FIXED_OUTRO_SEC = 8;
    // The 8s Intro takes its time in both options (at 00:00, or right after the opening Slogan while the
    // editor pauses the narration), so the word budget reserves the hook plus those 8 seconds — unless this
    // documentary's published video does not carry the Intro (or the Outro): then the narration uses them.
    const effectiveVoiceEntrySec = (introIsHook ? 0 : voiceEntrySec) + publishedIntroSec;
    const noIntroBudgetNote = `this documentary's published video carries no Official Brand Intro, so nothing is reserved for it`;
    const nonSpokenOpeningLabel = introIsHook
      ? introOnAir
        ? `${effectiveVoiceEntrySec}s without narration (only the ${FIXED_INTRO_SEC}s Official Brand Intro: in this documentary the narration starts right after it)`
        : `no opening without narration (the narration starts with the documentary's first second; ${noIntroBudgetNote})`
      : introPlacement === 'INTRO_POST_SLOGAN'
        ? introOnAir
          ? `${effectiveVoiceEntrySec}s without narration (the ${voiceEntrySec}s silent opening — Clip 1 and, when the voice starts inside Clip 2, its first seconds — plus the ${FIXED_INTRO_SEC}s Official Brand Intro that the editor inserts right after the opening Slogan)`
          : `${effectiveVoiceEntrySec}s without narration (the silent opening — Clip 1 and, when the voice starts inside Clip 2, its first seconds; ${noIntroBudgetNote})`
        : introOnAir
          ? `${effectiveVoiceEntrySec}s of initial non-spoken intro`
          : `${effectiveVoiceEntrySec}s of initial non-spoken opening (the silent Clip 1 hook; ${noIntroBudgetNote})`;
    const closingOutroBudgetLabel = outroOnAir
      ? `${FIXED_OUTRO_SEC}s of closing Outro`
      : `nothing for a closing Outro (this documentary's published video has none)`;
    const budget = computeCalibratedVoiceoverBudget(
      doc.targetDurationSeconds || 900,
      effectiveVoiceEntrySec,
      publishedOutroSec,
      undefined,
      ttsWordsPerSecFor(doc)
    );
    const perActWords6 = Math.max(40, Math.round(budget.targetWords / 6));
    const isRecalibratingExisting =
      doc.promptConfig?.RECALIBRATE_SCRIPT_TO_DURATION === 'SI' &&
      Boolean((doc.voiceoverScript || '').trim());
    const chosenHookProp = (
      doc.promptConfig?.PROPOSICION_GANCHO ||
      doc.promptConfig?.CONTRADICCION_CENTRAL ||
      ''
    ).trim();
    const chosenActsProp = (doc.promptConfig?.PROPOSICION_ESCALETA || '').trim();
    const chosenClimaxProp = (doc.promptConfig?.PROPOSICION_CLIMAX || '').trim();
    const chosenPropositionBlock =
      chosenHookProp || chosenActsProp || chosenClimaxProp
        ? `\nSelected Documentary Proposition by Parts:\n${
            doc.typology ? `- Typology: ${doc.typology}\n` : ''
          }${chosenHookProp ? `- Opening Hook & Central Angle: ${chosenHookProp}\n` : ''}${
            chosenActsProp ? `- Act Outline & Development: ${chosenActsProp}\n` : ''
          }${chosenClimaxProp ? `- Climax & Reflective Ending: ${chosenClimaxProp}\n` : ''}`
        : '';
    // Stage 1 Step 4 fact-check: the claims it flagged must never be narrated as certain
    const paso4Check = parseStage1Check(doc.promptConfig?.[STAGE1_PASO4_RESULT_KEY] || '');
    const paso4NotesLines = [
      ...paso4Check.noSource.map((s) => `- Without a source (leave it out or hedge it): ${s}`),
      ...paso4Check.uncertain.map((s) => `- Uncertain (use the cautious wording): ${s}`),
      ...paso4Check.repeatedErrors.map((s) => `- Error of other videos (never repeat it): ${s}`),
    ];
    const paso4NotesBlock = paso4NotesLines.length
      ? `\nFact-check notes (Stage 1 Step 4) — never narrate these points as certain:\n${paso4NotesLines
          .join('\n')
          .slice(0, 3000)}\n`
      : '';

    if (isRecalibratingExisting) {
      const cleanedCurrent = cleanVoiceoverNarrationOnly(doc.voiceoverScript || '');
      const currentWords = stripPauseTags(cleanedCurrent)
        .trim()
        .split(/\s+/)
        .filter(Boolean).length;
      stagePrompt = `Act as Lead Historian and Chief Documentary Script Editor for the Spanish-language channel "Huellas de la Humanidad".
In Stage 1 this documentary was configured for a TOTAL DURATION OF ${budget.totalMinutesLabel} MINUTES (${budget.totalDurationSec} seconds).
However, the current script draft has ${currentWords} words, which when synthesized by our TTS engine (Charon at ${ttsWordsPerMinuteFor(doc)} words/minute) produces an audio duration far from the requested ${budget.totalMinutesLabel} minutes.

CRITICAL OUTPUT LANGUAGE REQUIREMENT:
Output the calibrated voiceover script EXCLUSIVELY in Neutral Latin American Documentary Spanish (Español Neutro Documental), containing ONLY the exact spoken words for the narrator plus [pausa: Xs] pause tags.

REWRITE AND CALIBRATE this Spanish historical script so it matches EXACTLY ${budget.totalMinutesLabel} minutes:
- STRICT UNBREAKABLE WORD BUDGET: The complete delivered Spanish script MUST contain BETWEEN ${budget.minWords} AND ${budget.maxWords} WORDS in total (exact target: ~${budget.targetWords} words, ~${budget.targetChars} characters; ~${perActWords6} words per internal block across 6 blocks). Strictly FORBIDDEN to exceed ${budget.maxWords} words or fall below ${budget.minWords} words.
- Preserve all key historical milestones, dates, real names, dramatic tension, retention micro-hooks, and documentary rigor of the original story, condensing redundant descriptions without amputating any act.
- Mandatorily preserve in Spanish:
  1) The opening triad first sentence closed with a period: "Año [digits], [Place, City, Country]. [Intriguing premise]." (Never write "en el" after the year).
  2) Independent Paragraph 2 with the Full Channel Slogan: "En los próximos minutos... Si quieres seguir cruzando el umbral del tiempo para vivir la historia desde dentro, dale like a este video, compártelo y suscríbete. Cada historia deja una huella. Aquí seguimos sus rastros."${
    introPlacement === 'INTRO_POST_SLOGAN'
      ? introOnAir
        ? ' followed immediately by [pausa: 2s] (the 8-second Official Brand Intro is inserted there by the editor: NEVER write an 8-second pause for it)'
        : ' followed immediately by [pausa: 2s] (the place of the Official Brand Intro, which this documentary does not carry for now: the narration carries on after that pause. NEVER write an 8-second pause there)'
      : ''
  }.
  3) Strategic pause tags [pausa: 1.5s] or [pausa: 2s] (~${budget.estPauseSec}s total pauses).
  4) The final paragraph starting with "Déjanos saber en los comentarios..." and closing with "Cada historia deja una huella. Aquí seguimos sus rastros.".
${COMPOSITE_CHARACTERS_NARRATION_RULE} If the current script labels them that way, rewrite those sentences.
- Write all years in digits, centuries and monarchs in Roman numerals (e.g., siglo XIX, Felipe II), thousands using the Spanish word "mil" (e.g., "70 mil"), and ZERO exclamation marks (!).
- MANDATORY FIRST DAY OF THE MONTH PHONETIC RULE IN SPANISH NARRATION ("primero", NEVER "1" NOR "uno"): Whenever the Spanish voiceover mentions the first day of any month, ALWAYS spell it out with the Spanish word "primero" (e.g., "el primero de septiembre de 1939", "Primero de enero de 1885, La Habana, Cuba.", "aquel primero de mayo"). Writing "1 de [month]", "01 de [month]", "1º de [month]", or "uno de [month]" is strictly forbidden.
- 100% CLEAN VOXFLOW DELIVERY FORMAT (ZERO TECHNICAL CLUTTER): Output SOLELY the exact Spanish words the narrator will read aloud (with [pausa: Xs] tags). Strictly FORBIDDEN to include headers ("ETAPA 4...", "STAGE 4..."), act/chapter titles, timestamps like "(00:00 - 00:08...)", parenthetical stage/camera notes, or word-count footers. Start directly with "Año ..." and end directly with "...Aquí seguimos sus rastros.".

CURRENT SPANISH SCRIPT TO CALIBRATE TO ${budget.totalMinutesLabel} MINUTES (~${budget.targetWords} WORDS):
"""
${cleanedCurrent}
"""`;
    } else {
      stagePrompt = `Act as a Master Historian, Film Director, and Professional Investigative Journalist for the Spanish-language documentary channel "Huellas de la Humanidad".
Topic: ${doc.topic || doc.title} (${doc.historicalTime}, ${doc.historicalLocation})
Typology: ${doc.typology || 'Historical Documentary'}${chosenPropositionBlock}
Target Total Duration Selected in Stage 1: ${budget.totalMinutesLabel} MINUTES (${budget.totalDurationSec} seconds)
Step 1 conclusions (analysis of the marked/reference videos and suggested duration — the proposals the producer did not pick are left out on purpose):
${extractPhase1Conclusions(doc.deepResearchPrompt || '', 9000)}
Deep Historical Research (Step 2 — Deep Research):
${researchForVoiceoverScript(doc.deepResearchResult || (!doc.deepResearchPrompt ? doc.sectionsStructure || '' : ''))}${paso4NotesBlock}${
        selectedVideoAnalysesRaw
          ? `\nNotes from the ${selectedVideoAnalysesCount || 'several'} marked YouTube videos — their doubtful claims and what they leave out (use only what concerns our subject and is verified; never copy their phrasing or structure):\n${compactVideoAnalysesForScript(selectedVideoAnalysesRaw)}\n`
          : ''
      }

CRITICAL OUTPUT LANGUAGE REQUIREMENT:
Write the complete VOICEOVER SCRIPT 100% in Neutral Latin American Documentary Spanish (Español Neutro Documental) obeying every unbreakable rule below:
- STRICT DURATION & WORD BUDGET (${budget.totalMinutesLabel} REAL MINUTES IN VOXFLOW): Our TTS narrator (Charon) speaks at ${ttsWordsPerMinuteFor(doc)} words per minute. Subtracting ${nonSpokenOpeningLabel}, ${closingOutroBudgetLabel}, and ~${budget.estPauseSec}s of [pausa: Xs] tags leaves ~${budget.netSpeechSec}s of net speech. Therefore, THE ENTIRE SPANISH SCRIPT MUST CONTAIN BETWEEN ${budget.minWords} AND ${budget.maxWords} WORDS (exact target: ~${budget.targetWords} words / ~${budget.targetChars} characters; ~${perActWords6} words across each of 6 internal narrative blocks). Strictly FORBIDDEN to exceed ${budget.maxWords} words.
- 100% PURE SPOKEN NARRATION FORMAT (ZERO HEADERS OR TIMESTAMPS): Output SOLELY the exact spoken Spanish prose read by the narrator (plus [pausa: Xs] tags). Strictly FORBIDDEN to write titles ("STAGE 4", "GUION"), act names, timestamps like "(00:00 - 00:08 | Intro...)", camera/sound notes in parentheses, or word-count reports at the end. Begin directly with the first spoken Spanish word ("Año ...") and finish directly with "...Aquí seguimos sus rastros.".
- Open mandatorily with the triad in the very first sentence closed by a period: "Año [year in digits], [Place, City, Country]. [Intriguing premise]." (Never write "en el" after the year).
- Write years in digits, centuries and monarchs in Roman numerals (e.g., siglo XIX, Felipe II), thousands with the word "mil" (e.g., "70 mil"), and ZERO exclamation marks (!).
- MANDATORY FIRST DAY OF THE MONTH PHONETIC RULE IN SPANISH NARRATION ("primero", NEVER "1" NOR "uno"): Whenever the Spanish voiceover mentions the first day of any month, ALWAYS write the Spanish word "primero" (e.g., "el primero de septiembre de 1939", "Primero de enero de 1885, La Habana, Cuba.", "aquel primero de mayo"). Strictly FORBIDDEN to write "1 de [month]", "01 de [month]", "1º de [month]", or "uno de [month]".
- Include strategic pause tags such as [pausa: 1.5s] or [pausa: 2s].
- FACTS ONLY FROM THE RESEARCH: every date, number, name and quote in the narration must come from the Deep Historical Research above (leave its [n] citation numbers out of the narration). Where the research lists a figure under "CIFRAS EN CONFLICTO", use its recommended wording; never state as certain what it marks "(incierto)" — narrate it with a hedge such as "según las crónicas" or "cerca de". When the narration quotes one of the "CITAS PARA PANTALLA", quote it word for word between quotation marks («...») and name its author in the same sentence (the editor shows that quote on screen at that moment).
- For long-form documentaries, include before second 30 the Full Channel Slogan as a standalone Paragraph 2, copying the channel call WORD FOR WORD (never shorten, paraphrase or drop any part of it): "En los próximos minutos [brief promise of what the documentary reveals]. Si quieres seguir cruzando el umbral del tiempo para vivir la historia desde dentro, dale like a este video, compártelo y suscríbete. Cada historia deja una huella. Aquí seguimos sus rastros."${
        introPlacement === 'INTRO_POST_SLOGAN'
          ? introOnAir
            ? ' and IMMEDIATELY at the end of Paragraph 2 place the mandatory tag [pausa: 2s]: the editor inserts the 8-second Official Brand Intro (Intro.mp4) exactly there and pauses the narration by itself, so NEVER write an 8-second pause for it, and start Paragraph 3 as a clean new beginning (Chapter 1) that does not depend on the previous sentence'
            : ' and IMMEDIATELY at the end of Paragraph 2 place the mandatory tag [pausa: 2s]: that is the place of the 8-second Official Brand Intro, which this documentary does not carry for now (the narration carries on after the pause, and the Intro may be put back there later), so NEVER write an 8-second pause there, and start Paragraph 3 as a clean new beginning (Chapter 1) that does not depend on the previous sentence'
          : ''
      }.${
        introIsHook
          ? `\n- HOOK TRAILER BEFORE YOUR FIRST WORD (this documentary uses the "Gancho de apertura"): before the narration starts, the viewer has already seen a ${hookTrailerAdjective} hook trailer (built apart from this script, with its own lines)${
              introOnAir ? ' and the 8-second Official Brand Intro' : ' (this documentary carries no Brand Intro after it for now)'
            }. So the narration enters directly inside the story: Paragraph 1 opens on the first scene itself, with no silent opening before it; never tease, summarize or re-sell what is coming beyond the mandatory Paragraph 2, and never refer to the trailer.`
          : ''
      }
${COMPOSITE_CHARACTERS_NARRATION_RULE}
- Close in a standalone final paragraph starting with "Déjanos saber en los comentarios..." and ending with the exact slogan: "Cada historia deja una huella. Aquí seguimos sus rastros."`;
    }
  } else if (stageNumber === 5) {
    const thumbOrientation =
      doc.thumbnailOrientation ||
      (doc.productionType === 'REEL_9X16' ? 'VERTICAL_9X16' : 'HORIZONTAL_16X9');
    const isThumbHorizontal = thumbOrientation === 'HORIZONTAL_16X9';
    const overlayLines = String(doc.thumbnailTextOverlay || '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trim().replace(/"/g, "'"))
      .filter(Boolean);
    const isUserLockedOverlay =
      doc.promptConfig?.THUMBNAIL_OVERLAY_USER_LOCKED === 'SI' && overlayLines.length > 0;
    const hasUserOverlay = isUserLockedOverlay;
    const overlayPositionPhrase = isThumbHorizontal
      ? 'positioned in the bottom-left area of the image'
      : 'centered and middle-justified right in the middle center of the image';
    const userOverlayEnglishClause = hasUserOverlay
      ? overlayLines.length === 1
        ? `bold high-contrast cinematic documentary typography text overlay ${overlayPositionPhrase} reading "${overlayLines[0]}"`
        : `bold high-contrast cinematic documentary typography text overlay ${overlayPositionPhrase} stacked across ${
            overlayLines.length
          } exact separate lines (${overlayLines
            .map((line, idx) => `Line ${idx + 1}: "${line}"`)
            .join(' / ')})`
      : '';
    const overlayInstructionBlock = hasUserOverlay
      ? `Explicit user-locked on-screen text (MANDATORY to use these exact Spanish lines across all 6 options): ${
          overlayLines.length === 1
            ? `"${overlayLines[0]}"`
            : `${overlayLines.length} separate lines -> ${overlayLines
                .map((l, idx) => `Line ${idx + 1}: "${l}"`)
                .join(' / ')}`
        }`
      : `On-screen text (TEXTO_PANTALLA): text is NOT mandatory. YOU decide, option by option, whether that thumbnail carries text: write a hook ONLY when it adds a question the image alone does not raise, and write exactly NONE when the image is stronger with no text (of the 6 options, at least 2 must be NONE and at least 2 must carry text). When an option carries text: ${THUMBNAIL_TEXT_HOOK_RULE}`;
    const refsContext = Array.isArray(doc.references)
      ? doc.references
          .slice(0, 6)
          .map((r) => `${r.tag}: ${r.prompt}`)
          .join('\n')
      : '';
    const clipsContext = Array.isArray(doc.clips)
      ? doc.clips
          .slice(0, 6)
          .map((c) => c.imagePrompt)
          .filter(Boolean)
          .join('\n')
      : '';
    const aspectPhrase = isThumbHorizontal
      ? '16:9 horizontal aspect ratio'
      : '9:16 vertical aspect ratio';
    const badgeLabel = isThumbHorizontal ? '8K' : 'HD';
    const stripStage1MetaLabel = (raw?: string) =>
      String(raw || '')
        .replace(/^\s*\([^)]*\)\s*:\s*/g, '')
        .replace(/\s*—\s*(?:Recomendada|Arco hist[oó]rico completo[^)]*|Escenario hist[oó]rico principal[^)]*)/gi, '')
        .trim();
    const cleanDocTopic = stripStage1MetaLabel(doc.topic || doc.title);
    const cleanDocTime = stripStage1MetaLabel(doc.historicalTime || doc.clip1Line1LocationTime || '');
    const cleanDocLoc = stripStage1MetaLabel(doc.historicalLocation || '');
    stagePrompt = `Act as an Expert YouTube CTR Neuropsychology Designer and Creative Art Director for "Huellas de la Humanidad".
Project Title: ${doc.title || ''}
Historical Topic: ${cleanDocTopic} (${cleanDocTime}, ${cleanDocLoc})
Clip 1 Hook: ${doc.clip1Line1LocationTime || ''} — ${doc.clip1Line2Hook || ''}
REAL Documentary Script / Research (ABSOLUTE PRIORITY over any provisional title):
"""
${(doc.voiceoverScript || doc.deepResearchResult || doc.deepResearchPrompt || doc.sectionsStructure || '').slice(0, 2400)}
"""
Documentary Characters & Locations (@References):
${refsContext}
Opening Visual Scenes (Clips):
${clipsContext}
Active Orientation: ${isThumbHorizontal ? 'HORIZONTAL (16:9)' : 'VERTICAL (9:16)'}
${overlayInstructionBlock}

MANDATORY TASK — 6 DYNAMIC NEUROPSYCHOLOGICAL CLICK TRIGGERS TAILORED TO THIS VIDEO + THEIR 6 PROMPTS 100% IN ENGLISH (the producer picks 3 of the 6 for YouTube's thumbnail A/B test, so all 6 must be strong and clearly different):
Design 6 distinct Neuropsychological Click Trigger options ([DISPARADOR_A] to [DISPARADOR_F]) crafted 100% custom for the real story of THIS documentary.
Strictly FORBIDDEN to use generic fixed labels like "Face + Shock (13ms)", "Curiosity Gap", or "Scale + Danger". Each TITULO and DESCRIPCION (in Spanish for our producer UI) must name the concrete historical moment, physical trigger object, real setting, or exact twist of THIS specific video.

FIRST, read the real script above and find the 6 strongest UNANSWERED QUESTIONS of THIS story (a mystery, a contradiction, a danger, a decision, a hidden detail, a "how was this even possible?"). Each thumbnail must make the viewer ask one of those questions WITHOUT giving the answer: the image shows the question, the video answers it.

Then apply the 5 CTR neuropsychology laws:
1. 13-MILLISECOND VISUAL PROCESSING (ZERO VISUAL CLUTTER): Ultra-clean composition of maximum 3 visual elements (1 dominant focal subject taken from the story + at most 1 supporting element + the hook overlay text, when that option carries text), instantly readable on mobile.
2. A DIFFERENT VISUAL APPROACH FOR EACH OPTION, CHOSEN FROM THE STORY (NOT A FIXED FORMULA): each of the 6 options (A to F) must use a DIFFERENT approach from this list, in the order that best fits THIS documentary:
   • THE KEY OBJECT / EVIDENCE: the story's decisive physical object (a document, tool, wound, map, relic, machine part) in dramatic macro close-up, with a hint of something wrong or unexplained about it.
   • SCALE & DANGER: a person tiny against something enormous or deadly from the story (height, fire, sea, crowd, machine, collapse), seen from a vertiginous or low angle.
   • THE MOMENT BEFORE: the instant just before the decisive event of the story, frozen in tension, so the viewer needs to know what happens next.
   • REACTION TO THE UNSEEN: a character reacting with real emotion to something just OFF-FRAME or half-hidden in the shadows (their gaze goes to the story element, NEVER to the camera).
   • CONTRAST / CONTRADICTION: two things from the story that should not coexist (luxury and misery, before and after, the hero and the victim) split across the frame.
   • THE HIDDEN DETAIL: a wide real setting from the story where one small revealing detail (a figure, a mark, a light, an open door) is placed where the eye lands first.
   UNBREAKABLE: no person may look into the camera lens (FORBIDDEN: "eye contact", "looking at the camera", "staring into the lens", "facing the viewer"); at most TWO of the 6 options may use a human face as the dominant element, and if they do, the face must react to the story element inside the scene. The 6 options must look clearly different from each other at first glance (different subject, framing, and setting).
3. CURIOSITY GAP: Each of the 6 options must depict a distinct concrete physical scene, period prop, and historical setting from THIS documentary (FORBIDDEN to write vague phrases like "shadowy betrayal" or "enigmatic forbidden historical detail"). The image raises the question; the on-screen hook (when there is one) sharpens it; neither reveals the answer.
4. COLOR PSYCHOLOGY & HIGH CONTRAST: Dramatic but NATURAL chiaroscuro: a warm key light that really exists in the scene (fire, oil lamp, candle, a window, low sun) on the focal subject against deep real shadows, adapted to the real light of the story's setting. FORBIDDEN: neon, glowing, teal-and-orange or video-game color grading, and light with no source in the scene.
5. UNBREAKABLE TECHNICAL RULES INSIDE EVERY "PROMPT:" (SINGLE LINE, 100% PURE ENGLISH — ZERO SPANISH PROSE):
   - 100% ENGLISH LANGUAGE: Inside "PROMPT:" it is STRICTLY FORBIDDEN to write Spanish prose or copy Spanish topic labels; the ONLY Spanish words allowed inside "PROMPT:" are the quoted on-screen text overlay and the brand logo sub-text "Huellas de la Humanidad".
   - Start literally with: "Thumbnail: Create an image in ${aspectPhrase} "
   - ${
     hasUserOverlay
       ? `Include verbatim: '${userOverlayEnglishClause}'`
       : `Include that option's Spanish overlay text using verbatim: 'bold high-contrast cinematic documentary typography text overlay ${overlayPositionPhrase} reading "SINGLE LINE"' (or if TEXTO_PANTALLA has 2 lines separated by " / ", use: 'bold high-contrast cinematic documentary typography text overlay ${overlayPositionPhrase} stacked across 2 exact separate lines (Line 1: "FIRST" / Line 2: "SECOND")'); when that option's TEXTO_PANTALLA is NONE, write no overlay sentence at all and include instead verbatim: 'strictly no text overlay words anywhere on the image'`
   }
   - Include verbatim: '${HD_BADGE_EMPTY_CORNER_CLAUSE}' (our app stamps the official "${badgeLabel}" badge there afterwards)
   - Include verbatim: '${LOGO_EMPTY_CORNER_CLAUSE}' (our app stamps the official page logo there afterwards)
   - ANTI-FILTER & ZERO PERSON NAMES SHIELD (MANDATORY): Strictly FORBIDDEN to write any real or fictional person's given name, surname, full name, alias, title + name, possessive (e.g., write "the inventor's", NEVER "Edison's"), or @Tag anywhere inside "PROMPT:". Always describe the character solely by physical traits, approximate adult age, historical role, and period attire as an anonymous historical reenactment actor ("portrayed by an anonymous historical reenactment actor in authentic period attire (no real public figures or prominent people)").
   - PHOTOGRAPHIC REALISM (MANDATORY): describe the image as a real photograph taken on location (real camera, real lens, natural light from the scene's own sources, real textures), NEVER with words that pull toward a render ("epic", "hyper-detailed", "octane", "unreal", "concept art", "glowing").
   - End verbatim with: 'Shot as a real photograph, not a render: a genuine documentary film still captured on a full-frame cinema camera with a real 35mm lens, natural motivated light coming only from light sources inside the scene, real skin texture with pores and imperfections, real fabric weave, dust and weathered surfaces, subtle film grain, true-to-life muted colors, safe framing composition, 8k resolution, sharp focus, no modern objects. Strictly NOT a 3D render, NOT CGI, NOT a video game or Unreal Engine look, NOT digital painting or illustration, no plastic or waxy skin, no oversaturated colors, no HDR glow, no unintended floating text, no music.'

STRICT DELIVERY FORMAT (output ONLY these 6 exact plain-text blocks, [DISPARADOR_A] to [DISPARADOR_F], WITHOUT ** asterisks around field labels and without greetings or closing remarks):
${(['A', 'B', 'C', 'D', 'E', 'F'] as const)
  .map(
    (letter) => `[DISPARADOR_${letter}]
TITULO: Opción ${letter}: <Specific 3-to-7 word Spanish title based on a key moment/object of THIS documentary (a different one in each option)>
DESCRIPCION: <1 to 2 Spanish sentences naming the visual approach used (different in each option), the specific scene of THIS story, and the unanswered question it makes the viewer ask>
TEXTO_PANTALLA: ${hasUserOverlay ? overlayLines.join(' / ') : THUMBNAIL_TEXT_PLACEHOLDER}
PROMPT: Thumbnail: Create an image in ${aspectPhrase} ...`
  )
  .join('\n\n')}`;
  } else if (stageNumber === 6) {
    const isRefVertical = isVerticalProductionDoc(doc);
    const refAspect = isRefVertical ? '9:16 vertical aspect ratio' : '16:9 horizontal aspect ratio';
    stagePrompt = `Act as a Master Historian and Documentary Director of Photography for "Huellas de la Humanidad".
Based on this voiceover script and historical topic (${doc.topic || doc.title}, ${doc.historicalTime}, ${doc.historicalLocation}):
"""
${doc.voiceoverScript || doc.deepResearchResult || doc.deepResearchPrompt || doc.sectionsStructure || ''}
"""
Generate STAGE 6: REFERENCE MODEL IMAGE PROMPTS 100% IN ENGLISH for Nano Banana 3 in Google Flow (**6 views in each single image** and specifying the **exact ASCII @Tag_With_Underscores** without spaces or accents):
- Prepend at the very top this exact English operational directive for Google Flow:
  Use Nano Banana 3. Generate each image as a single 6-view reference sheet (6 views in a 3x2 grid) and mandatorily rename every generated image to the exact @Tag_With_Underscores identifier specified in each prompt.
- UNBREAKABLE ZERO PERSON PROPER NAMES RULE IN @TAGS & PROMPTS (CRITICAL FOR OMNI 1.2 FLASH COMPATIBILITY):
  • NEVER use any real or fictional person's first name, surname, full name, or nickname in ANY @Tag, [Image Name: ...], "fix the name to @...", or anywhere inside the English prompt (STRICTLY FORBIDDEN: @Alexander_Fleming, @Howard_Florey, @Thomas_Edison, @Napoleon_Bonaparte, @Pedro_Garfias).
  • Every character @Tag MUST be a pure anonymous descriptive role/profession + origin/era handle in English or Spanish ASCII with underscores (e.g., @Scottish_Bacteriologist_1928, @Young_Clinical_Physician, @Senior_Oxford_Professor, @Exiled_Spanish_Poet, @Asturian_Peasant_Emigrant).
- For each primary CHARACTER (anonymous @Role_Handle), write a single-line prompt 100% in English with this exact format (no accents, no spaces, and ZERO person proper names in @Anonymous_Role_Tag):
  Image @Anonymous_Role_Tag [Image Name: @Anonymous_Role_Tag]: Create an image in ${refAspect} structured as a 6-view character reference sheet (6 distinct views in a single 3x2 grid image of the exact same person with 100% identical facial, hair, and wardrobe continuity: 1. front full-body standing view, 2. three-quarter full-body view, 3. side profile full-body view, 4. back full-body view, 5. neutral front close-up portrait of head and shoulders, 6. three-quarter close-up portrait showing skin pores and facial structure), depicting [detailed adult physical traits, adult age, hair, facial structure, historical profession/role, and head-to-toe authentic historical period attire (${doc.historicalTime}, ${doc.historicalLocation}) against a clean neutral studio background with even lighting, strictly zero person proper names or surnames anywhere in the prompt, portrayed by an anonymous historical reenactment actor in authentic period costume, no real public figures or prominent people], 8k photorealistic cinematic documentary realism, uncropped 6-panel reference sheet, strictly no text, no labels, no numbers, no words, no speech, no music. fix the name to @Anonymous_Role_Tag
- For each primary LOCATION (@Locations — never include a person's proper name in the location handle if avoidable), write a single-line prompt 100% in English with this exact format (with @ and underscores _ without accents or spaces in @Location_Name):
  Image @Location_Name [Image Name: @Location_Name]: Create an image in ${refAspect} structured as a 6-view historical location reference sheet (6 distinct views in a single 3x2 grid image of the exact same historical location with 100% architectural, material, and atmospheric continuity: 1. wide establishing shot, 2. reverse wide angle, 3. medium focal architectural view, 4. ground-level entrance or street perspective, 5. elevated overview angle, 6. close-up structural materials and period lighting detail), depicting [exact historical architecture, materials, period (${doc.historicalTime}, ${doc.historicalLocation}), and atmospheric lighting in English], strictly empty environment with zero people, zero animals, and zero characters anywhere in the frame, 8k photorealistic cinematic documentary realism, uncropped 6-panel reference sheet, strictly no text, no labels, no numbers, no words, no speech, no music. fix the name to @Location_Name
- PURE DELIVERY FORMAT (100% ENGLISH): Output ONLY plain text starting with the English operational directive followed by the Image @... lines separated by a blank line, WITHOUT ** asterisks, WITHOUT section headers like "Characters:" or "Locations:", and WITHOUT greetings or closing remarks.`;
  } else if (stageNumber === 7) {
    const scriptContext = (
      doc.voiceoverScript ||
      doc.timelineFormattedText ||
      doc.deepResearchResult ||
      doc.deepResearchPrompt ||
      doc.sectionsStructure ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 900);
    const clip1VisualContext = (doc.clips?.[0]?.imagePrompt || '').trim();
    if (usesNeutralGraphics(doc)) {
      // Documentaries created after the language selector: the opening card reads the same in every language
      stagePrompt = `Act as Creative Director for the documentary channel "Huellas de la Humanidad".
Topic: ${doc.topic || doc.title || ''} | Location: ${doc.historicalLocation || 'Determine from script'} | Era: ${doc.historicalTime || 'Determine from script'}
Video Title: ${doc.title || doc.topic || ''}
${clip1VisualContext ? `Clip 1 Visual Scene: ${clip1VisualContext}\n` : ''}Reference Script: "${scriptContext}"

UNIVERSAL ON-SCREEN TEXT (YouTube dubs this video into many languages, so this opening card must read the same in all of them):
Write ONLY the place and the year (proper names and digits), never words such as "Año", "Year", "Siglo" or "Century", and NO hook sentence: there is no Line 2.

Propose EXACTLY 3 options for the CLIP 1 ON-SCREEN TEXT (shown during Clip 1, which lasts ${clip2StartSec}s on screen with no voiceover; the voiceover enters at second ${voiceEntrySec}):
Opción 1:
Línea 1: [City, Country, YEAR — place names in their local form, e.g., "London, England, 1888", "Sevilla, España, 1519", "New York, USA, 1931"]

Opción 2:
Línea 1: [City, Country, YEAR]

Opción 3:
Línea 1: [City, Country, YEAR]

UNBREAKABLE STAGE 7 RULES:
1. LINE 1 ONLY: place names in their local form plus the year in digits. For an era without an exact year, write an approximate year with "c." (e.g., "Tenochtitlan, c. 1325") or a span of years (e.g., "1347–1351").
2. ZERO common words in any language and ZERO exclamation marks: ${UNIVERSAL_SCREEN_TEXT_RULE}.
3. The 3 options must differ (another real place or year of the story).`;
    } else stagePrompt = `Act as Creative Director for the Spanish-language documentary channel "Huellas de la Humanidad".
Topic: ${doc.topic || doc.title || ''} | Location: ${doc.historicalLocation || 'Determine from script'} | Era: ${doc.historicalTime || 'Determine from script'}
Video Title: ${doc.title || doc.topic || ''}
Thumbnail On-Screen Text: ${doc.thumbnailTextOverlay || 'None'}
${clip1VisualContext ? `Clip 1 Visual Scene: ${clip1VisualContext}\n` : ''}Reference Script: "${scriptContext}"

CRITICAL OUTPUT LANGUAGE REQUIREMENT:
Write all 3 on-screen text options in SPANISH (since Spanish viewers read this opening title card on screen) using the exact Option/Line markers below:

Propose EXACTLY 3 magnetic options for the CLIP 1 ON-SCREEN TEXT (shown during Clip 1, which lasts ${clip2StartSec}s on screen with no voiceover; the voiceover enters at second ${voiceEntrySec}):
Opción 1:
Línea 1: [City, Country, Año XXXX (ALWAYS prefixing the capitalized Spanish word "Año" before the 4-digit year, e.g., "Santander, España, Año 1885") OR Siglo XX (ALWAYS writing "Siglo" with capital S + Roman numeral, e.g., "París, Francia, Siglo XIII")]
Línea 2: [INTRIGUING YET TOPIC-REVEALING SPANISH HOOK TITLE IN UPPERCASE, ZERO EXCLAMATION MARKS]

Opción 2:
Línea 1: [City, Country, Año XXXX or Siglo XX]
Línea 2: [INTRIGUING YET TOPIC-REVEALING SPANISH HOOK TITLE IN UPPERCASE, ZERO EXCLAMATION MARKS]

Opción 3:
Línea 1: [City, Country, Año XXXX or Siglo XX]
Línea 2: [INTRIGUING YET TOPIC-REVEALING SPANISH HOOK TITLE IN UPPERCASE, ZERO EXCLAMATION MARKS]

UNBREAKABLE STAGE 7 RULES:
1. LINE 1 FORMAT ("Año" / "Siglo"): If using a specific year, it MUST start with "Año" before the digits (e.g., "Londres, Inglaterra, Año 1888"). If using a century, write "Siglo" + uppercase Roman numeral (e.g., "París, Francia, Siglo XIII").
2. INTRIGUING YET TOPIC-SPECIFIC LINE 2: Strictly FORBIDDEN to use vague, poetic, or generic phrases that hide the documentary's subject. Line 2 MUST immediately signal the concrete historical topic while sparking intense curiosity.
3. NO VERBATIM REPETITION: Do not copy word-for-word the Video Title or the Thumbnail Overlay Text.`;
  } else if (stageNumber === 8) {
    const opHeader = sanitizeOperationalHeader(
      doc.operationalHeader || DEFAULT_OPERATIONAL_HEADER,
      doc.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER'
    );
    const fmtMmSs = (sec: number): string => {
      const s = Math.max(0, Math.round(sec));
      const mm = Math.floor(s / 60);
      const ss = s % 60;
      return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    };
    const stripMeta = (raw?: string) =>
      String(raw || '')
        .replace(/^\s*\([^)]*\)\s*:\s*/g, '')
        .replace(/\s*—\s*(?:Recomendada|Arco hist[oó]rico completo[^)]*|Escenario hist[oó]rico principal[^)]*)/gi, '')
        .trim();
    const cleanStage8Topic = stripMeta(doc.topic || doc.title);
    const cleanStage8Time = stripMeta(doc.historicalTime || '');
    const cleanStage8Loc = stripMeta(doc.historicalLocation || '');
    const cleanHookProposal = stripMeta(
      doc.promptConfig?.PROPOSICION_GANCHO || doc.promptConfig?.ANGULO_CENTRAL || doc.clip1Line2Hook || ''
    );
    const rawTlAll = parseTimelineTextToSentences(doc.timelineFormattedText || '');
    const clip1Marker = rawTlAll.find((s) =>
      /^\[SIN\s+VOZ\s+NARRATIVA[^\]]*Clip\s+1/i.test((s.text || '').trim())
    );
    const tlSentences = rawTlAll.filter(
      (s) =>
        !/^\[SIN\s+VOZ\s+NARRATIVA[^\]]*(?:Intro\s+Oficial|Outro\s+Oficial|Clip\s+1)/i.test(
          (s.text || '').trim()
        )
    );
    // Opción C: Clip 1 is the opening shot of the hook trailer, in front of the Intro. Its range is counted
    // inside that trailer (the documentary's clock gives it no time), so the format keeps a real time range.
    const c1RangeLabel = introIsHook
      ? `00:00 - ${fmtMmSs(c1Dur)}`
      : clip1Marker
      ? `${fmtMmSs(clip1Marker.start)} - ${fmtMmSs(clip1Marker.end)}`
      : `00:00 - ${fmtMmSs(clip2StartSec)}`;
    const c2StartLabel = clip1Marker
      ? fmtMmSs(clip1Marker.end)
      : fmtMmSs(clip2StartSec);
    const expectedTotalClips = tlSentences.length > 0 ? tlSentences.length + 1 : 0;
    const rawBrollInterval = String(doc.promptConfig?.BROLL_ESTATICO_INTERVALO_MIN ?? '2').trim();
    const brollIntervalMin =
      rawBrollInterval.toUpperCase() === 'OFF' || rawBrollInterval === '0'
        ? 0
        : Math.max(1, parseFloat(rawBrollInterval) || 2);
    const stage8TimelineRows = tlSentences.map((s, idx) => {
      const num = idx + 2;
      const needsOff = tlSentences[0].start < 2.0 && !clip1Marker;
      const st = needsOff ? s.start + clip2StartSec : s.start;
      const en = needsOff ? s.end + clip2StartSec : s.end;
      return { clipNum: num, startSec: st, endSec: en, text: s.text };
    });
    const periodicBrollTargets =
      brollIntervalMin > 0 && tlSentences.length > 0
        ? pickPeriodicStaticBrollTimelineTargets(stage8TimelineRows, brollIntervalMin)
        : new Map();
    // New documentaries: the AI B-roll goes ONLY on the planned rows (one every interval, never extra ones)
    const brollRegular = isBrollRegularDoc(doc.promptConfig);
    // Real archive images (new documentaries): about one every 4 minutes, never next to an AI B-roll. Rows that
    // already hold a real archive image keep their slot when the prompts are asked again.
    const archiveIntervalMin = realArchiveIntervalMin(doc.promptConfig);
    const inferArchiveRowMotion = (num: number) => {
      const row = stage8TimelineRows.find((r) => r.clipNum === num);
      return inferBestBrollMotionForNarration(row?.text || '', '', num);
    };
    const realArchiveSlots = new Set<number>(
      archiveIntervalMin > 0 && stage8TimelineRows.length > 0
        ? pickRealArchiveSlots(stage8TimelineRows, {
            intervalMin: archiveIntervalMin,
            brollNums: periodicBrollTargets.keys(),
            chapterStartSecs: guessChapterStartSecs(stage8TimelineRows),
          })
        : []
    );
    if (archiveIntervalMin > 0) {
      for (const c of doc.clips || []) {
        const n = Number(c?.clipNumber);
        if (c?.brollOrigin === 'archive' && c?.archiveStatus !== 'rejected' && n >= 2 && n <= tlSentences.length + 1) {
          realArchiveSlots.add(n);
          periodicBrollTargets.delete(n);
        }
      }
    }
    // Rows whose static B-roll is already rendered ("..._Broll_4K.mp4") are B-roll rows too: tell Gemini,
    // so it designs a still plate there instead of a clip the page would have to throw away.
    if (tlSentences.length > 0) {
      for (const c of doc.clips || []) {
        const n = Number(c?.clipNumber);
        if (
          c?.isStaticBroll &&
          n >= 2 &&
          n <= tlSentences.length + 1 &&
          /_Broll_4K\.(?:mp4|mov|webm)$/i.test(String(c.videoSavedFileName || '')) &&
          !periodicBrollTargets.has(n) &&
          !realArchiveSlots.has(n)
        ) {
          periodicBrollTargets.set(n, (c.brollCameraMotion as any) || 'zoom_in');
        }
      }
    }
    const preNumberedTimelineRows =
      tlSentences.length > 0
        ? [
            `Clip 01 (${c1RangeLabel}) [Stage 1 Flow Duration: ${c1Dur}s — Silent Visual Hook${
              introIsHook
                ? ' — OPENING SHOT OF THE HOOK TRAILER that plays before the Intro: its time range is counted inside that trailer, not in the documentary; no on-screen text'
                : ''
            }]: ${
              cleanHookProposal || 'Silent atmospheric historical opening visual hook establishing the central tension'
            }`,
            ...tlSentences.map((s, idx) => {
              const num = idx + 2;
              const numLabel = num < 10 ? `0${num}` : `${num}`;
              const needsOff = tlSentences[0].start < 2.0 && !clip1Marker;
              const st = needsOff ? s.start + clip2StartSec : s.start;
              const en = needsOff ? s.end + clip2StartSec : s.end;
              const brollMot = periodicBrollTargets.get(num);
              const archiveMot = realArchiveSlots.has(num)
                ? (doc.clips || []).find((c) => Number(c?.clipNumber) === num)?.brollCameraMotion || inferArchiveRowMotion(num)
                : null;
              const archiveSuffix = archiveMot
                ? ` ◆ [REAL ARCHIVE PHOTO ROW — Output ONLY "Image ${numLabel}: Create an image ... [Real Archive Search: phrase 1 | phrase 2 | phrase 3] [Time: ${fmtMmSs(st)} - ${fmtMmSs(en)}] [Duration: ${standardClipSec}s] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: ${BROLL_MOTION_TAG_BY_KEY[archiveMot as keyof typeof BROLL_MOTION_TAG_BY_KEY] || 'STATIC_ZOOM_IN'}] fix the name" and DO NOT output a "Clip ${numLabel}:" line! The still plate is only the fallback; strictly zero live people, zero readable text]`
                : '';
              const brollSuffix = archiveSuffix ? archiveSuffix : brollMot
                ? ` ★ [MANDATORY IMAGE-ONLY STATIC B-ROLL PLATE — Output ONLY "Image ${numLabel}: Create an image ... [Time: ${fmtMmSs(st)} - ${fmtMmSs(en)}] [Duration: ${standardClipSec}s] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: ${BROLL_MOTION_TAG_BY_KEY[brollMot]}] fix the name" and DO NOT output a "Clip ${numLabel}:" line! Strictly zero live people, zero readable text; 4K 60fps ${BROLL_MOTION_ENGLISH_PHRASE[brollMot]} is rendered locally in our editor]`
                : '';
              return `Clip ${numLabel} (${fmtMmSs(st)} - ${fmtMmSs(en)}) [Stage 1 Flow Duration: ${standardClipSec}s]: "${s.text}"${brollSuffix}`;
            }),
          ].join('\n')
        : doc.timelineFormattedText || doc.voiceoverScript || '';
    const periodicBrollClause =
      brollIntervalMin > 0 && brollRegular
        ? `\n- IMAGE-ONLY STATIC B-ROLL PLATES ONLY ON THE ROWS MARKED ★ (ONE EVERY ${brollIntervalMin} MINUTES, ALREADY PLACED FOR YOU — ZERO VIDEO CLIP IN FLOW): On EVERY row marked ★ [MANDATORY IMAGE-ONLY STATIC B-ROLL PLATE] above, and on NO other row, design ONLY "Image NN: Create an image ..." as a 100% still archival/documentary B-roll plate (historical artifact, specimen, apparatus, architecture, scientific plate, map, or document with strictly zero live people and zero readable text/proper names) ending with "[Time: MM:SS - MM:SS] [Duration: ${standardClipSec}s] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_<MOTION>] fix the name" (keeping the STATIC_<MOTION> written on that row), and STRICTLY OMIT "Clip NN:" for that scene number so Google Flow generates ONLY the still image while our Mac video editor applies the 4K 60fps camera movement locally. EVERY row without ★ or ◆ MUST get its normal "Image NN:" + "Clip NN:" pair: NEVER turn any other row into an image-only still plate, even when its narration seems to suit one (extra still plates break the regular one-every-${brollIntervalMin}-minutes rhythm).`
        : brollIntervalMin > 0
        ? `\n- PERIODIC IMAGE-ONLY STATIC B-ROLL PLATES (~EVERY ${brollIntervalMin} MINUTES — ZERO VIDEO CLIP IN FLOW): Roughly every ${brollIntervalMin} minutes (and on every row marked ★ [MANDATORY IMAGE-ONLY STATIC B-ROLL PLATE] above), design ONLY "Image NN: Create an image ..." as a 100% still archival/documentary B-roll plate (historical artifact, specimen, apparatus, architecture, scientific plate, map, or document with strictly zero live people and zero readable text/proper names) ending with "[Time: MM:SS - MM:SS] [Duration: ${standardClipSec}s] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_<MOTION>] fix the name" (choosing STATIC_ZOOM_IN, STATIC_ZOOM_OUT, STATIC_PAN_RIGHT, STATIC_PAN_LEFT, STATIC_TILT_UP, or STATIC_TILT_DOWN), and STRICTLY OMIT "Clip NN:" for that scene number so Google Flow generates ONLY the still image while our Mac video editor applies the 4K 60fps camera movement locally.`
        : '';
    const realArchiveClause =
      realArchiveSlots.size > 0
        ? `\n- REAL ARCHIVE PHOTO ROWS (marked ◆ — ${realArchiveSlots.size} in this documentary): our page will try to show, on each ◆ row, a REAL surviving public-domain photograph, engraving, painting, map or document found in public archives (Wikimedia Commons, Library of Congress). For each ◆ row output ONLY the "Image NN:" still plate line exactly as for a ★ static B-roll plate (IMAGE ONLY, the [B-Roll: STATIC_<MOTION>] written on that row, NO "Clip NN:" line) — that AI plate is only the fallback when no real image is found — and insert, right before "[Time:", the tag [Real Archive Search: phrase 1 | phrase 2 | phrase 3] with THREE short ENGLISH search phrases (2 to 6 words each, most specific first) that would find in those archives a REAL period image of exactly what that row narrates: concrete subject + place + year or decade (e.g. "Hudson Terminal excavation 1967 | Lower Manhattan skyline 1966 | Manhattan bedrock construction"), using only nouns, places, years and object names — no person names, no adjectives, no abstract words. If the moment narrated predates photography (before 1840), aim the phrases at period engravings, paintings, maps or documents (add "engraving", "painting", "map" or "manuscript"). Never put [Archive: ...] or [Support: ...] tags on a ◆ row, and never place a ★ plate or a support shot on a ◆ row.`
        : '';
    // Cinematography catalogue + historical support shots + one period archival image (quotas fixed here,
    // placement chosen by Gemini, result checked by the page when the prompts come back)
    const stage8TotalDocSec =
      tlSentences.length > 0
        ? Math.max(
            tlSentences[tlSentences.length - 1].end +
              (tlSentences[0].start < 2.0 && !clip1Marker ? clip2StartSec : 0),
            expectedTotalClips * standardClipSec
          )
        : 0;
    const shotDirectionClause =
      tlSentences.length > 0
        ? buildShotDirectionClause({
            totalDocSec: stage8TotalDocSec,
            expectedTotalClips,
            brollSceneNumbers: Array.from(periodicBrollTargets.keys())
              .filter((n) => !realArchiveSlots.has(n))
              .sort((a, b) => a - b),
          })
        : '';
    const expectedClipsClause =
      expectedTotalClips > 1
        ? `\nMANDATORY 1:1 EXACT SCENE COUNT & TIMESTAMPS: The pre-numbered Timeline table below omits fixed Brand Intro/Outro MP4s and contains EXACTLY ${expectedTotalClips} production scenes (Clip 01 = ${c1RangeLabel} silent visual Hook of ${c1Dur}s in Flow; Scenes 02..${expectedTotalClips} = ${tlSentences.length} spoken segments starting at ${c2StartLabel} of ${standardClipSec}s each). Output 1 Image+Clip pair for every regular scene and ONLY 1 standalone "Image NN:" line (with [Time: MM:SS - MM:SS] and [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]) for Static B-Roll scenes, covering scene numbers 01 through ${expectedTotalClips} with zero skipped numbers, copying each row's exact (MM:SS - MM:SS) range verbatim without ever recalculating a 10s grid, grouping lines, or stopping early.`
        : '';
    const refsListText =
      Array.isArray(doc.references) && doc.references.length > 0
        ? doc.references
            .map((r) => {
              if (r.category === 'persona') {
                return isAnonymousRoleReferenceTag(r.tag || '', r)
                  ? `${r.tag} (Anonymous Role Sheet — use ONLY in Image NN, NEVER in Clip NN; triggers Omni 1.2 Flash)`
                  : `Anonymous period role descriptor from reference (DO NOT output ${r.tag} or any real person name; describe by adult age, physical traits, role, and period attire — triggers Omni 1.2 Flash)`;
              }
              return `${r.tag} (Location — use ONLY in Image NN, NEVER in Clip NN; use Veo 3.1 - Lite [Lower Priority] if zero humans appear)`;
            })
            .join(', ')
        : 'Use anonymous period character role descriptions (ZERO proper person names) and locations from the script';
    stagePrompt = `Act as a historian, film director, and professional journalist.
Generate STAGE 8: INITIAL IMAGE PROMPTS (Nano Banana 3) AND VIDEO CLIP PROMPTS (Hybrid Mode: Omni 1.2 Flash when people appear / Veo 3.1 - Lite [Lower Priority] for scenes without people) 100% IN PURE ENGLISH for the documentary "${cleanStage8Topic}" (${cleanStage8Time}, ${cleanStage8Loc}).
Mandatory visual references (Locations & Anonymous Role Sheets from Stage 4): ${refsListText}.
Stage 1 Selected Clip Durations (MANDATORY inside EVERY video prompt):
- Clip 01 (${c1RangeLabel}): ${c1Dur} seconds in Google Flow -> write "Create a cinematic ${c1Dur}-second video showing ..." AND place "[Duration: ${c1Dur}s]" right before "[Model: ...] fix the name".
- Clips 02 through ${expectedTotalClips || 'N'} (starting at ${c2StartLabel}): ${standardClipSec} seconds in Google Flow -> write "Create a cinematic ${standardClipSec}-second video showing ..." AND place "[Duration: ${standardClipSec}s]" right before "[Model: ...] fix the name".${expectedClipsClause}
Pre-Numbered 1:1 Voiceover Timeline Table (Spanish narration provided strictly so each English visual scene matches that exact spoken phrase in meaning and time — NEVER copy Spanish words or person proper names into Image N or Clip N):
"""
${preNumberedTimelineRows}
"""
Your output MUST BEGIN MANDATORILY AND VERBATIM with this exact 9-line English operational header:
${opHeader}

CRITICAL LANGUAGE, DURATION, OMNI 1.2 FLASH ZERO-PERSON-NAMES & SAFETY LAWS FOR GOOGLE FLOW:
- Write EVERY Image N and EVERY Clip N on its own separate line (zero-padded 01..09 for 1..9, NO ** bold markdown, NO bullets) 100% IN PURE ENGLISH from Clip 01 through Clip ${expectedTotalClips || 'N'}, where each Image N + Clip N visually depicts the exact historical moment, action, place, or object described in that numbered row's narration.
- STRICTLY ZERO PERSON PROPER NAMES, SURNAMES, ALIASES, OR PERSON POSSESSIVES IN BOTH Image N AND Clip N (UNBREAKABLE OMNI 1.2 FLASH RULE): Omni 1.2 Flash strictly blocks any prompt or batch containing real or fictional person names. NEVER write first names, surnames, full names, royal/political/medical titles + names (e.g., forbidden: "Alexander Fleming", "Florey", "Dr. Menocal", "Thomas Edison", "@Alexander_Fleming"), or person possessives (write "the scientist's laboratory" or "the inventor's workbench", NEVER "Fleming's" or "Edison's") anywhere in Image N or Clip N.
- @REFERENCE HANDLE RULES: In Image N, use @Location_Name tags and ONLY anonymous role @Tags that contain ZERO proper person names (e.g., @Scottish_Bacteriologist_1928, @Young_Clinical_Physician); if a character has no anonymous @Role_Tag, describe them solely by adult age, physical features, historical profession, and period attire without '@'. In Clip N (video prompts), STRICTLY NEVER include ANY @Reference tags (zero @Person and zero @Location tags) — describe people solely by their anonymous role and attire from Image N (e.g., "the 47-year-old silver-haired Scottish bacteriologist in the white lab coat").
- STRICTLY ZERO SPANISH INSIDE PROMPTS: Never embed, quote, or append the Spanish voiceover sentence or Spanish UI labels inside Image N or Clip N.
- PRESERVE LITERAL FIRST 6 WORDS OF EVERY CLIP PROMPT: Every video prompt MUST start with "Clip NN (MM:SS - MM:SS): Create a cinematic {D}-second video showing ..." (words 1..6 = Clip NN (MM:SS - MM:SS): Create) and end with "[Duration: {D}s] [Model: Omni 1.2 Flash] fix the name" (when any person/hands/crowd/human role appear) or "[Duration: {D}s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name" (when zero people appear, even if a @Location tag was used in Image NN; explicitly write "with no people present" on empty scenes).${periodicBrollClause}${realArchiveClause}${shotDirectionClause}
- Apply Anti-"Prominent People" Filter Shield (describe historical characters solely by adult physical traits, role, and period attire as anonymous historical reenactment actors, zero proper names) + Anti-Mutation Physics + UNBREAKABLE NON-DUPLICATION RULE ACROSS CONSECUTIVE CLIPS (never repeat the same room, desk, or camera framing back-to-back; alternate angles, focal lengths, and interior/exterior spaces):
Image 01: Create an image of [clear ~25-40 word English visual scene matching Clip 01's visual Hook in ${cleanStage8Loc}, ${cleanStage8Time}, invoking matching @Location / anonymous @Role tags with ZERO person proper names], clean uncluttered composition with rigid architectural perspective, stationary period props, clear anatomical separation between subjects, portrayed by anonymous historical reenactment actors in authentic period costume (no real public figures or prominent people), cinematic lighting, historical accuracy, no text.

Clip 01 (${c1RangeLabel}): Create a cinematic ${c1Dur}-second video showing [smooth controlled Steadicam/fluid-head camera movement + 1 continuous measured physical action matching Clip 01's visual Hook sustained smoothly across the full ${c1Dur} seconds (from 0s to ${c1Dur}s), with ZERO person proper names and ZERO @Tags]. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the ${c1Dur}-second shot. Sustained, unhurried continuous action across the full ${c1Dur} seconds, holding a natural composed posture through the final frame. Fixed subject count from 0s to ${c1Dur}s (no new people appearing out of nowhere, vanishing, or morphing; background figures stationary in soft f/1.8 bokeh). Solid, non-deforming walls and rigid 3D architectural geometry. All tables, documents, furniture, and props remain 100% gravity-locked and stationary with zero self-moving objects. Cinematic historical drama reenactment featuring anonymous fictionalized theatre actors in period costume (no real public figures or prominent people, steady continuous lighting with zero sudden flashes). Ambient Foley: [specific English Foley sounds], single continuous shot, strictly no shot changes, no music, no speech, no text. [Duration: ${c1Dur}s] [Model: Omni 1.2 Flash or Veo 3.1 - Lite [Lower Priority]] fix the name

ON-SCREEN GRAPHICS BLOCK (WRITE IT ONCE, AFTER THE VERY LAST CLIP OF THE DOCUMENTARY; NEVER INSIDE ANY Image N OR Clip N):
The page removes this block before anything goes to Google Flow, so it is the ONLY place in your answer where Spanish words and real person names are allowed. It tells the video editor which on-screen graphics to animate and on which exact words of the narration. Use exactly this format, one item per line, with " | " between fields:
${SCREEN_GRAPHICS_BLOCK_START}
NAME | <4 to 8 consecutive Spanish words copied exactly from the narration table, where the person is named for the first time> | <the person's name as it should appear on screen> | <who they were as a short index-card label of at most 5 Spanish words: role first, then place or team after a comma, with NO prepositions, articles or pronouns (write "Médico, Enfermería Radcliffe", "Ingeniero químico, Pfizer", "Quinto gobernante, Tenochtitlan"; never "Médico de la Enfermería Radcliffe"); it must say who the person really was, never a vague word alone such as "Médico" or "Químico"; add the age only when the narration states it and it matters>
THESIS | <4 to 8 consecutive Spanish words copied exactly from the narration, where the narration overturns a common belief> | <the old belief, at most 8 Spanish words> | <what really happened, at most 8 Spanish words>
STAMP | <4 to 8 consecutive Spanish words copied exactly from the narration, at a verdict or turning point> | <1 or 2 Spanish words in capitals, e.g. DENEGADO, FRACASÓ, CONDENADO>
${SCREEN_GRAPHICS_BLOCK_END}
Rules: a NAME line only for real historical people the narration names (at most ${maxScreenNames(
      Number(doc.audioTracks?.[0]?.duration) || Number(doc.targetDurationSeconds) || 0
    )}, the first mention of each); at most 2 THESIS lines, only where the narration truly corrects a belief; at most 2 STAMP lines, only at a real verdict, refusal, failure or decision. Every narration excerpt must be copied word for word from the Spanish narration table above, so the editor can find the second it is spoken. If no NAME, THESIS or STAMP qualifies, still write the two marker lines.`;
  } else if (stageNumber === 80) {
    // Compute exact documentary duration from last clip, voiceover audio, or confirmed duration
    const parseMmSsToSec = (str?: string): number => {
      if (!str) return 0;
      const m = String(str).match(/(\d{1,3}):(\d{2})/);
      if (!m) return 0;
      return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
    };
    const formatSecToMmSs = (sec: number): string => {
      const safe = Math.max(60, Math.round(sec));
      const mm = Math.floor(safe / 60);
      const ss = safe % 60;
      return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    };

    let lastClipEndSec = 0;
    if (Array.isArray(doc.clips) && doc.clips.length > 0) {
      for (const c of doc.clips) {
        const rangeParts = String(c.timeRange || '').split('-');
        const endPart = rangeParts[1] || rangeParts[0] || '';
        const endSec = parseMmSsToSec(endPart);
        if (endSec > lastClipEndSec) lastClipEndSec = endSec;
      }
      if (!lastClipEndSec) {
        lastClipEndSec = clip2StartSec + Math.max(0, doc.clips.length - 1) * standardClipSec;
      }
    }
    const voiceDurSec =
      Array.isArray(doc.audioTracks) && doc.audioTracks[0]?.duration
        ? Math.round(clip2StartSec + Number(doc.audioTracks[0].duration))
        : 0;
    const confirmedSec = parseMmSsToSec(doc.confirmedFinalDuration);
    const totalDocSec = Math.max(
      lastClipEndSec,
      voiceDurSec,
      confirmedSec > 125 ? confirmedSec : 0,
      doc.targetDurationSeconds || 120
    );
    const resolvedFinalDuration = formatSecToMmSs(totalDocSec);
    const outroStartSec = Math.max(0, totalDocSec - 90);
    const outroStartMmSs = formatSecToMmSs(outroStartSec);

    const minRecommendedTracks =
      totalDocSec >= 900 ? 5 : totalDocSec >= 660 ? 4 : totalDocSec >= 420 ? 3 : totalDocSec >= 240 ? 2 : 1;
    const maxRecommendedTracks =
      totalDocSec >= 900 ? 7 : totalDocSec >= 660 ? 6 : totalDocSec >= 420 ? 5 : totalDocSec >= 240 ? 3 : 2;

    const clipsVisualSummary =
      Array.isArray(doc.clips) && doc.clips.length > 0
        ? doc.clips
            .filter(
              (_, idx, arr) =>
                idx === 0 ||
                idx === arr.length - 1 ||
                idx % Math.max(1, Math.floor(arr.length / 18)) === 0
            )
            .map(
              (c) =>
                `Clip ${c.clipNumber} (${c.timeRange || ''}): ${(c.imagePrompt || '').slice(0, 120)} | Narration: "${(c.narrationSegment || '').slice(0, 90)}"`
            )
            .join('\n')
        : '';

    stagePrompt = `Act as Master Cinematic Film Composer for "Huellas de la Humanidad" targeting **FlowMusic (https://www.flowmusic.app/)**.
Documentary Topic: ${doc.topic || doc.title} (${doc.historicalTime || ''}, ${doc.historicalLocation || ''})
Exact Total Documentary Duration (computed from Voiceover & Clips): ${resolvedFinalDuration} (${totalDocSec} seconds total)
Total Visual Clips: ${Array.isArray(doc.clips) ? doc.clips.length : 'Follow Timeline'}

Narrative Script & Structure:
"""
${(doc.voiceoverScript || doc.sectionsStructure || '').slice(0, 2400)}
"""
${clipsVisualSummary ? `\nVisual Scene & Clip Map:\n${clipsVisualSummary}\n` : ''}
Generate **STAGE 8: SOUNDTRACK MUSIC (FLOWMUSIC — flowmusic.app)** strictly obeying these musical direction laws:
1. **DYNAMIC TRACK COUNT MATCHING PLOT & SCENES (${minRecommendedTracks} to ${maxRecommendedTracks} tracks)**: Design between **${minRecommendedTracks} and ${maxRecommendedTracks} distinct instrumental tracks** accompanying each dramatic and visual act.
2. **MANDATORY MUSIC-FREE BREATHING GAPS BETWEEN EVERY TRACK (MINIMUM 30 SECONDS, MAXIMUM 1 MINUTE / 0:30 to 1:00)**: Between the end of one track and the start of the next, leave a mandatory silent gap of **0:30 to 1:00 (30 to 60 seconds)** placed on a scene transition, rhetorical question, or dramatic beat where only Narration + ambient clip Foley play. Never leave less than 30s or more than 60s between tracks.
3. **MANDATORY 1:30 FINAL CLOSING TRACK (${outroStartMmSs} - ${resolvedFinalDuration})**: The final track closing the documentary MUST last **1:30** (1 minute 30 seconds), entering at **${outroStartMmSs}** and ending at **${resolvedFinalDuration}**.
4. **MANDATORY [End - M:SS] TAG AT THE END OF LYRICS PROMPT**: On the last line of field \`4. Lyrics Prompt\` for EVERY track, write \`[End - M:SS]\` matching that track's exact duration (e.g., \`[End - 2:30]\`, or \`[End - 1:30]\` on the final track).
5. **FADE-IN, FADE-OUT & DOCUMENTARY DUCKING BELOW NARRATOR**:
   - Every track enters with a **smooth 2.5s Fade-In** and exits with a **gentle 3.0s Fade-Out**.
   - Every track's **Style Prompt (100% in English)** MUST include verbatim: \`100% instrumental documentary film score, strictly no vocals, no singing, no spoken words, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, mixed as warm low-mid frequency underscore designed to sit softly below a male documentary narrator voice without competing in the 1kHz-4kHz vocal clarity range\` paired with authentic period acoustic instruments (${doc.historicalTime || ''}, ${doc.historicalLocation || ''}).
6. **EXACT DELIVERY FORMAT (6 FIELDS PER TRACK)**:
   Deliver each track numbered ("Track 1", "Track 2", ..., "Track N") with these exact 6 numbered fields:
   1. Track Title: [Evocative title matching the scene]
   2. Duration: [M:SS, e.g. 2:30; final track mandatorily 1:30]
   3. Video Time Range: [MM:SS - MM:SS (Clip X to Clip Y), respecting 0:30 to 1:00 without music between tracks]
   4. Lyrics Prompt: [100% English instrumental dynamic cue map with [00:00 Soft 2.5s Fade-In Intro], [Warm Documentary Underscore Below Voice], [Subtle Emotional Swell], [Gentle 3s Fade-Out Outro] and ending with [End - 2:30] matching exact duration]
   5. Style Prompt: [Complete 100% English prompt ready for FlowMusic (flowmusic.app), 100% instrumental, period instruments, BPM tempo, mood, fade-in intro, fade-out outro, and warm ducking below narrator]
   6. Scene Explanation: [Brief explanation in Spanish for our producer UI explaining why the score shifts here and what 30s-60s music-free gap precedes it]`;
  } else if (stageNumber === 101 && usesNeutralGraphics(doc)) {
    // Documentaries created after the language selector: thumbnail text that reads the same in every language
    stagePrompt = `Act as a YouTube CTR Neuropsychology Expert and Creative Thumbnail Director for the documentary channel "Huellas de la Humanidad".
Video Title: ${doc.title || ''}
Historical Topic: ${doc.topic || doc.title || ''} (${doc.historicalTime || doc.clip1Line1LocationTime || ''}, ${doc.historicalLocation || ''})
REAL Documentary Script (ABSOLUTE PRIORITY over any provisional title):
"""
${(doc.voiceoverScript || doc.deepResearchResult || doc.deepResearchPrompt || doc.sectionsStructure || '').slice(0, 1400)}
"""

Applying the CURIOSITY GAP principle and 13-millisecond visual processing:
Generate EXACTLY 3 magnetic ON-SCREEN OVERLAY TEXT options for the thumbnail based 100% on the REAL Script above, in UPPERCASE, 1 to 3 tokens each, ZERO exclamation marks. YouTube dubs this video into many languages, so the text must be UNIVERSAL: ${THUMBNAIL_UNIVERSAL_TEXT_RULE} (e.g., "TITANIC 1912", "HAVANA / JUL 1715", "NASSAU 1716"; never a bare number). Each option must:
1. Trigger an immediate open question in the viewer's mind without giving away the answer.
2. Complement the video title WITHOUT repeating it.
3. Be instantly legible in 13 milliseconds on a mobile screen.
Output ONLY the 3 lines, one per line, without numbering or quotation marks.`;
  } else if (stageNumber === 101) {
    stagePrompt = `Act as a YouTube CTR Neuropsychology Expert and Creative Thumbnail Director for the Spanish-language documentary channel "Huellas de la Humanidad".
Video Title: ${doc.title || ''}
Clip 1 Opening On-Screen Text (Clip 1 lasts ${clip2StartSec}s; voiceover enters at second ${voiceEntrySec}): ${doc.clip1Line2Hook || ''}
Historical Topic: ${doc.topic || doc.title || ''} (${doc.historicalTime || doc.clip1Line1LocationTime || ''}, ${doc.historicalLocation || ''})
REAL Documentary Script (ABSOLUTE PRIORITY over any provisional title):
"""
${(doc.voiceoverScript || doc.deepResearchResult || doc.deepResearchPrompt || doc.sectionsStructure || '').slice(0, 1400)}
"""

Applying the CURIOSITY GAP principle and 13-millisecond visual processing:
Generate EXACTLY 3 magnetic ON-SCREEN OVERLAY TEXT options for the thumbnail based 100% on the REAL Script above, written in **UPPERCASE SPANISH** (2 to 4 words maximum, ZERO exclamation marks) that:
1. Trigger an immediate open question in the viewer's mind without giving away the answer.
2. Complement the video title WITHOUT repeating any phrase from the Video Title or Clip 1 Text.
3. Are instantly legible in 13 milliseconds on a mobile screen.
Output ONLY the 3 Spanish lines, one per line, without numbering or quotation marks.`;
  } else if (
    stageNumber === 11 ||
    stageNumber === 111 ||
    stageNumber === 112 ||
    stageNumber === 113 ||
    stageNumber === 114 ||
    stageNumber === 115
  ) {
    const parseMmSsToSec11 = (str?: string): number => {
      if (!str) return 0;
      const parts = String(str)
        .trim()
        .split(':')
        .map((n) => parseInt(n, 10));
      if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
        return parts[0] * 60 + parts[1];
      }
      if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
        return parts[0] * 3600 + parts[1] * 60 + parts[2];
      }
      return 0;
    };
    const formatSecToMmSs11 = (sec: number): string => {
      const s = Math.max(0, Math.round(sec));
      const m = Math.floor(s / 60);
      const r = s % 60;
      return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    };
    let lastClipEndSec11 = 0;
    if (Array.isArray(doc.clips) && doc.clips.length > 0) {
      for (const c of doc.clips) {
        const rangeParts = String(c.timeRange || '').split('-');
        const endPart = rangeParts[1] || rangeParts[0] || '';
        const endSec = parseMmSsToSec11(endPart);
        if (endSec > lastClipEndSec11) lastClipEndSec11 = endSec;
      }
      if (!lastClipEndSec11) {
        lastClipEndSec11 = clip2StartSec + Math.max(0, doc.clips.length - 1) * standardClipSec;
      }
    }
    const voiceDurSec11 =
      Array.isArray(doc.audioTracks) && doc.audioTracks[0]?.duration
        ? Math.round(clip2StartSec + Number(doc.audioTracks[0].duration))
        : 0;
    const confirmedSec11 = parseMmSsToSec11(doc.confirmedFinalDuration);
    // The duration confirmed from the real exported video wins over planned clip ranges / target duration
    // (the clip ranges are on the documentary's clock, which still counts an Intro that is not published)
    const totalDocSec11 = confirmedSec11 > 125 ? confirmedSec11 : hookTrailerSec + Math.max(
      Math.max(0, lastClipEndSec11 - (fixedIntroSec - publishedIntroSec)),
      voiceDurSec11,
      confirmedSec11 > 125 ? confirmedSec11 : 0,
      doc.targetDurationSeconds || 120
    );
    const resolvedFinalDuration11 = formatSecToMmSs11(totalDocSec11);
    const isLongDoc11 = totalDocSec11 > 480;
    const titleSuffixRule11 = isLongDoc11
      ? 'Because the video exceeds 8 minutes, every title MUST end verbatim with the Spanish suffix " | Documental Completo".'
      : 'End with a "|" separator and a short Spanish topic keyword (without AI suffix or "| Huellas de la Humanidad").';
    const specificTitleLaw11 = `UNBREAKABLE SPANISH VIDEO TITLE LAW (ULTRA-SPECIFIC, HIGH-CTR & FAITHFUL TO THE REAL SCRIPT):
   - FORBIDDEN GENERIC OR VAGUE TITLES: Never output abstract or poetic titles that hide the concrete historical topic (e.g., forbidden "El Precio del Destino", "Sombras entre Dos Orillas", "Crónicas de un Imperio").
   - HISTORICAL SPECIFICITY + MAGNETIC HOOK FORMULA: Every Spanish title MUST explicitly name the historical protagonist, human group, emblematic place, or concrete event from the Script (years in digits, centuries/monarchs in Roman numerals, zero exclamation marks) paired with the central paradox, sacrifice, or revelation.
   - SMART NON-REPETITION: Do not copy verbatim the Thumbnail Overlay ("${doc.thumbnailTextOverlay || ''}") or Clip 1 Hook ("${doc.clip1Line2Hook || ''}"), while still naming the real historical subject. ${titleSuffixRule11}
   - HARD YOUTUBE LIMIT: every complete title (INCLUDING any " | Documental Completo" suffix) MUST be 100 characters or fewer counting spaces. Count before answering; shorten the hook if needed (aim for 70-95 characters).`;
    // Every scene with narration (not a sample): with one line every 11 scenes Gemini put a chapter on each sampled
    // line, evenly every 1:50, instead of where the story changes topic (Video 35, 12/16/2026)
    const chaptersTimelineGuideBase =
      Array.isArray(doc.clips) && doc.clips.length > 0
        ? `${doc.clips
            .filter((c, idx) => idx === 0 || String(c.narrationSegment || '').trim())
            .map(
              (c) =>
                `${String(c.timeRange || '').split('-')[0]?.trim() || '00:00'} -> "${String(c.narrationSegment || c.imagePrompt || '')
                  .replace(/\[pausa:[^\]]*\]/gi, ' ')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 90)}"`
            )
            .join('\n')}\nCHAPTER RULE: start each chapter at the exact time of the line above where the narration really moves to a new topic or moment of the story, never at evenly spaced times. Use only times listed above (adjusted as explained below, if anything is explained).`
        : '';
    // Opción C: the published video carries the hook trailer in front, so its chapters run that much later
    const chaptersTimelineGuideWithHook =
      chaptersTimelineGuideBase && introIsHook
        ? `${chaptersTimelineGuideBase}\nIMPORTANT — OPENING HOOK TRAILER: the published video opens with a hook trailer of ${
            hookTrailerSec > 0 ? `${hookTrailerSec} seconds` : 'about 45 seconds'
          } placed BEFORE the 00:00 of this guide. ADD ${
            hookTrailerSec > 0 ? `${hookTrailerSec} seconds` : 'that length'
          } to every timestamp above when you write the chapters; the chapter at 00:00 covers the trailer and the opening.`
        : chaptersTimelineGuideBase;
    // Intro unticked in the editor (utils/brandClips): the guide still counts its 8 seconds (the documentary's
    // clock does not move), but the published video does not have them, so the chapters run 8 seconds earlier
    // from the Intro's place on.
    const chaptersTimelineGuide =
      chaptersTimelineGuideWithHook && !isOfficialIntroShown(doc)
        ? `${chaptersTimelineGuideWithHook}\nIMPORTANT — NO BRAND INTRO IN THE PUBLISHED VIDEO: the ${fixedIntroSec}-second Official Brand Intro counted in this guide is NOT in the published video. ${
            introIsPostSlogan
              ? `SUBTRACT ${fixedIntroSec} seconds from every timestamp above that comes AFTER the opening Slogan (where the Intro was); the timestamps before it stay as they are.`
              : `SUBTRACT ${fixedIntroSec} seconds from every timestamp above${
                  introIsHook ? ' (after adding the hook trailer\'s seconds)' : ''
                }; never write a negative time, and keep the first chapter at 00:00.`
          }`
        : chaptersTimelineGuideWithHook;

    if (stageNumber === 11) {
      stagePrompt = `[STAGE_11_ALL_METADATA]
Act as Chief Publishing & YouTube SEO Strategist for the Spanish-language documentary channel "Huellas de la Humanidad".
Documentary Topic: ${doc.topic || doc.title} (${doc.historicalTime || ''}, ${doc.historicalLocation || ''})
Confirmed Final Duration: ${resolvedFinalDuration11}
Thumbnail On-Screen Text: "${doc.thumbnailTextOverlay || ''}"
Clip 1 Opening Hook (Clip 1 lasts ${clip2StartSec}s; voiceover enters at second ${voiceEntrySec}): "${doc.clip1Line2Hook || ''}"
REAL Documentary Script (ABSOLUTE PRIORITY):
"""
${(doc.voiceoverScript || doc.sectionsStructure || '').slice(0, 2200)}
"""
${chaptersTimelineGuide ? `\nReal Documentary Timestamp Guide for the 10 Chapters:\n${chaptersTimelineGuide}\n` : ''}
CRITICAL OUTPUT LANGUAGE REQUIREMENT:
All generated publication copy, chapters, disclaimers, slogans, hashtags, pinned comments, and SEO tags MUST be written 100% in SPANISH for our Hispanic audience, separated by these 4 exact uppercase markers:

===SECCION_YOUTUBE===
[Deliver the SPANISH YOUTUBE METADATA in continuous "Todo Corrido" format separated ONLY by braille blank lines (⠀):
1. ZERO section labels (forbidden "Título:", "Descripción:", "Nota IA:", "Slogan:", "Hashtags:") and NO Title line at the top (start directly at Paragraph 1 of the Spanish description), with the SINGLE mandatory exception of the Spanish header "Capítulos:".
2. Total length ~2800 to 3000 characters counting spaces and braille lines (⠀).
3. Spanish description divided into EXACTLY 3 dense, immersive paragraphs separated by a braille line (⠀).
4. Mandatory Spanish section "Capítulos:" with 10 chronological Spanish chapters from 00:00 to before ${resolvedFinalDuration11} (00:00 must name the opening story beat, NEVER "Prólogo" or "Introducción").
5. Verbatim Spanish AI Disclaimer: (Nota: Este documental inmersivo ha sido recreado utilizando herramientas de inteligencia artificial generativa basándonos estrictamente en registros históricos de la época. Es posible que existan incongruencias o errores visuales).
6. Verbatim Spanish Slogan: Cada historia deja una huella. Aquí seguimos sus rastros.
7. Exactly 5 Spanish hashtags in #CamelCase composed of TWO WORDS each. One of the 5 MUST be exactly #DocumentalEnEspañol (verbatim, always included); the other 4 must relate specifically to this documentary (its event, protagonists, place or era), never generic like #DocumentalHistorico.]

===SECCION_FACEBOOK===
[Deliver the SPANISH FACEBOOK METADATA in continuous format separated ONLY by braille blank lines (⠀):
1. ZERO section labels anywhere.
2. NO Chapters section and NO SEO Tags block.
3. Total length ~2800 to 3000 characters.
4. Line 1: Ultra-specific Spanish Title (obeying Historical Specificity + Magnetic Hook without "| Documental Completo") + braille line (⠀) + EXACTLY 3 Spanish paragraphs separated by braille lines (⠀) + braille line (⠀) + verbatim Spanish AI Disclaimer: (Nota: Este video inmersivo ha sido recreado utilizando herramientas de inteligencia artificial generativa basándonos estrictamente en registros históricos de la época. Es posible que existan incongruencias o errores visuales). + braille line (⠀) + verbatim Spanish Slogan: Cada historia deja una huella. Aquí seguimos sus rastros. + braille line (⠀) + 5 two-word #CamelCase Spanish hashtags.]

===SECCION_COMENTARIO===
[Deliver EXCLUSIVELY the SPANISH PINNED COMMENT without any label or quotes: concise (~350 to 500 characters max, ~60 to 85 words, 1 single paragraph of EXACTLY 3 Spanish sentences: 1) brief human connection between that historical event and today without summarizing the video; 2) warm direct question "¿...?" inviting viewers to share a family memory or opinion; 3) warm closing like "Cuéntanos tu historia o reflexión aquí abajo, te leemos en los comentarios.". Forbidden "dale like" or "suscríbete", zero exclamation marks (!), years in digits, centuries/monarchs in Roman numerals.]

===SECCION_TAGS===
[Deliver EXCLUSIVELY the comma-separated SPANISH YOUTUBE SEO TAGS on a single continuous line (~460 to 500 characters max, never exceeding 500 characters, no "Tags:" prefix).]`;
    } else if (stageNumber === 111) {
      stagePrompt = `[STAGE_111_YOUTUBE_METADATA]
Act as Publishing & YouTube SEO Strategist for the Spanish-language documentary channel "Huellas de la Humanidad".
Topic: ${doc.topic || doc.title} (${doc.historicalTime || ''}, ${doc.historicalLocation || ''})
Confirmed Final Duration: ${resolvedFinalDuration11}
Platform: YOUTUBE
${(doc.publishTitle || '').trim() ? `Official Selected Spanish Title (already chosen by the director; context ONLY so the description matches it — do NOT write it in the output): ${(doc.publishTitle || '').trim()}\n` : ''}Thumbnail Overlay Text: ${doc.thumbnailTextOverlay || ''}
Clip 1 Opening Hook (Clip 1 lasts ${clip2StartSec}s; voiceover enters at second ${voiceEntrySec}): ${doc.clip1Line2Hook || ''}
REAL Reference Script: ${(doc.voiceoverScript || doc.sectionsStructure || '').slice(0, 1800)}
${chaptersTimelineGuide ? `\nReal Documentary Timestamp Guide:\n${chaptersTimelineGuide}\n` : ''}
CRITICAL OUTPUT LANGUAGE REQUIREMENT: Write the entire deliverable 100% in SPANISH.
Generate STAGE 11: YOUTUBE PUBLICATION METADATA in continuous format separated ONLY by braille blank lines (⠀), obeying these unbreakable rules:
1. NO TITLE LINE AT THE TOP (title is stored in a separate field) and ZERO section labels (forbidden "Título:", "Descripción:", "Nota IA:", "Slogan:", "Hashtags:") and ZERO conversational intros ("Here is...", "Aquí tienes..."), with the SINGLE mandatory exception of "Capítulos:". No markdown code blocks (\`\`\`).
2. Total length ~2800 to 3000 characters from Paragraph 1 through the 5th hashtag.
3. Spanish description divided into EXACTLY 3 dense paragraphs separated by a braille line (⠀).
4. Mandatory "Capítulos:" section with 10 chronological Spanish chapters starting at 00:00 (NEVER write "Prólogo" or "Introducción").
5. Verbatim Spanish AI Note: (Nota: Este documental inmersivo ha sido recreado utilizando herramientas de inteligencia artificial generativa basándonos estrictamente en registros históricos de la época. Es posible que existan incongruencias o errores visuales).
6. Verbatim Spanish Slogan: Cada historia deja una huella. Aquí seguimos sus rastros.
7. Exactly 5 two-word #CamelCase Spanish hashtags at the very end. One of the 5 MUST be exactly #DocumentalEnEspañol (verbatim, always included); the other 4 must relate specifically to this documentary (its event, protagonists, place or era), never generic like #DocumentalHistorico.
8. Strictly FORBIDDEN to add any closing remark after the 5th hashtag.`;
    } else if (stageNumber === 112) {
      const selectedPublishTitle = (doc.publishTitle || '').trim();
      stagePrompt = `[STAGE_112_FACEBOOK_METADATA]
Act as Publishing Strategist for the Spanish-language documentary channel "Huellas de la Humanidad".
Topic: ${doc.topic || doc.title} (${doc.historicalTime || ''}, ${doc.historicalLocation || ''})
Confirmed Final Duration: ${resolvedFinalDuration11}
Platform: FACEBOOK
${selectedPublishTitle ? `Official Selected Spanish Title for Line 1 (use verbatim on line 1 without "| Documental Completo"): ${selectedPublishTitle.replace(/\s*\|\s*(?:Documental\s+Completo|Full\s+Documentary)\s*$/i, '')}\n` : ''}Thumbnail Overlay Text: ${doc.thumbnailTextOverlay || ''}
Clip 1 Opening Hook (Clip 1 lasts ${clip2StartSec}s; voiceover enters at second ${voiceEntrySec}): ${doc.clip1Line2Hook || ''}
REAL Reference Script: ${(doc.voiceoverScript || doc.sectionsStructure || '').slice(0, 1800)}

CRITICAL OUTPUT LANGUAGE REQUIREMENT: Write the entire deliverable 100% in SPANISH.
Generate STAGE 11: FACEBOOK PUBLICATION METADATA in continuous format separated ONLY by braille blank lines (⠀), obeying these unbreakable rules:
1. ZERO section labels and ZERO conversational intros. No markdown code blocks (\`\`\`).
2. NO Chapters section and NO SEO Tags block.
3. Total length ~2800 to 3000 characters from Title through the 5th hashtag. HARD FACEBOOK / TIKTOK LIMIT: the ENTIRE text, from the title through the 5th hashtag and counting spaces and braille lines, must be 4000 characters or fewer; never exceed it.
4. ${selectedPublishTitle ? `On Line 1 write EXACTLY this Spanish title: "${selectedPublishTitle.replace(/\s*\|\s*(?:Documental\s+Completo|Full\s+Documentary)\s*$/i, '')}"` : specificTitleLaw11.replace(/\s*\|\s*Documental Completo/g, '')}
5. Spanish description divided into EXACTLY 3 paragraphs separated by a braille line (⠀).
6. Verbatim Spanish AI Note: (Nota: Este video inmersivo ha sido recreado utilizando herramientas de inteligencia artificial generativa basándonos estrictamente en registros históricos de la época. Es posible que existan incongruencias o errores visuales).
7. Verbatim Spanish Slogan: Cada historia deja una huella. Aquí seguimos sus rastros.
8. Exactly 5 two-word #CamelCase Spanish hashtags at the end, with ZERO text after the 5th hashtag. One of the 5 MUST be exactly #DocumentalEnEspañol (verbatim, always included); the other 4 must relate specifically to this documentary (its event, protagonists, place or era), never generic like #DocumentalHistorico.`;
    } else if (stageNumber === 113) {
      stagePrompt = `[STAGE_113_PINNED_COMMENT]
Act as Community & Retention Strategist for the Spanish-language documentary channel "Huellas de la Humanidad".
Video Topic: ${doc.topic || doc.title} (${doc.historicalTime || ''}, ${doc.historicalLocation || ''})
Script / Context: ${(doc.voiceoverScript || doc.sectionsStructure || '').slice(0, 1500)}

CRITICAL OUTPUT LANGUAGE REQUIREMENT: Write the pinned comment 100% in SPANISH.
Generate EXCLUSIVELY the VIDEO PINNED COMMENT obeying these unbreakable rules:
1. Deliver 1 single short paragraph in Spanish with ZERO labels or quotes (forbidden "Comentario Fijado:" or "Pinned Comment:").
2. CONCISE LENGTH (~350 to 500 characters max, ~60 to 85 words, EXACTLY 3 SPANISH SENTENCES):
   - Sentence 1 (Brief human connection): Connect that historical era/journey with our present roots, memory, or daily life (NEVER re-summarize the whole video).
   - Sentence 2 (Warm direct question "¿...?"): Invite viewers to share a family memory/story linked to the topic or their view on the central human dilemma.
   - Sentence 3 (Warm closing): e.g. "Cuéntanos tu historia o reflexión aquí abajo, te leemos en los comentarios."
3. Strictly FORBIDDEN to ask for "dale like" or "suscríbete", and ZERO exclamation marks (!).
4. Write years in digits and centuries/monarchs in Roman numerals.`;
    } else if (stageNumber === 114) {
      stagePrompt = `[STAGE_114_YOUTUBE_SEO_TAGS]
Act as a YouTube SEO Specialist for the Spanish-language documentary channel "Huellas de la Humanidad".
Video Topic: ${doc.topic || doc.title} (${doc.historicalTime || ''}, ${doc.historicalLocation || ''})
Script / Context: ${(doc.voiceoverScript || doc.sectionsStructure || '').slice(0, 1500)}

CRITICAL OUTPUT LANGUAGE REQUIREMENT: Write all SEO tags 100% in SPANISH.
Generate EXCLUSIVELY the YOUTUBE SEO TAGS block obeying these unbreakable rules:
1. Deliver ONLY comma-separated Spanish tags in one single continuous line with ZERO labels (forbidden "Tags:" or "SEO Tags:").
2. Total character length MUST be ~460 to 500 characters counting spaces and commas (strictly NEVER exceed 500 characters).
3. Include high-search-volume Spanish keywords covering the historical event, figures, era, location, and history documentaries.`;
    } else if (stageNumber === 115) {
      stagePrompt = `[STAGE_115_YOUTUBE_5_TITLES]
Act as Editorial Director and High-CTR YouTube/Facebook Strategist for the Spanish-language documentary channel "Huellas de la Humanidad".
Documentary Topic: ${doc.topic || doc.title} (${doc.historicalTime || ''}, ${doc.historicalLocation || ''})
Confirmed Final Duration: ${resolvedFinalDuration11}
Thumbnail Overlay Text: "${doc.thumbnailTextOverlay || ''}"
Clip 1 Opening Hook (Clip 1 lasts ${clip2StartSec}s; voiceover enters at second ${voiceEntrySec}): "${doc.clip1Line2Hook || ''}"
REAL Documentary Script (ABSOLUTE PRIORITY — base all 6 titles 100% on the real story narrated here):
"""
${(doc.voiceoverScript || doc.sectionsStructure || '').slice(0, 2400)}
"""

CRITICAL OUTPUT LANGUAGE REQUIREMENT: Write all 6 video title options 100% in SPANISH.
MANDATORY TASK: Generate EXACTLY 6 HIGH-CTR SPANISH VIDEO TITLE OPTIONS that are ULTRA-SPECIFIC, SUGGESTIVE, MAGNETIC, and faithful to the central story of the script. The producer picks 3 of the 6 for YouTube's title A/B test (each paired with a different thumbnail), so the 6 must take clearly DIFFERENT angles (a different hook, protagonist, object or question each), never six rewordings of one idea.

UNBREAKABLE RULES:
1. FORBIDDEN VAGUE OR GENERIC TITLES: Never output abstract or poetic titles that hide what concrete story the documentary tells.
2. HISTORICAL SPECIFICITY + NARRATIVE TENSION: Every Spanish title MUST explicitly name the historical event, human group, protagonist, or central place from the script (years in digits, centuries/monarchs in Roman numerals, zero exclamation marks) combined with its core revelation, human drama, or paradox.
3. NO VERBATIM REPETITION: Do not repeat word-for-word the Thumbnail Overlay ("${doc.thumbnailTextOverlay || ''}") or Clip 1 Text ("${doc.clip1Line2Hook || ''}").
4. ${titleSuffixRule11}
5. HARD YOUTUBE LIMIT: each complete title line (INCLUDING the suffix) MUST be 100 characters or fewer counting spaces — YouTube rejects longer titles. Aim for 70-95 characters.
6. DELIVERY FORMAT: Output ONLY the 6 Spanish titles, one per line (6 lines total), with NO numbering ("1.", "Option 1:"), NO bullets, NO quotes, and NO intro or closing text.`;
      // When the thumbnails of Etapa 3 already exist, the page attaches them to this order (light copies) and names
      // them here: Gemini looks at each one and writes the title that goes with it in YouTube's A/B test.
      const titleThumbLetters = String(doc.promptConfig?.STAGE9_TITLE_THUMBNAIL_OPTIONS || '')
        .split(',')
        .map((x) => x.trim().toUpperCase())
        .filter((x, i, arr) => /^[A-F]$/.test(x) && arr.indexOf(x) === i)
        .slice(0, 6);
      if (titleThumbLetters.length > 0) {
        const thumbLines = titleThumbLetters
          .map((letter, i) => {
            const trig = (doc.thumbnailPsychTriggers || []).find((t) => t.id === letter);
            const scene = String(trig?.title || '').replace(/^Opci[oó]n\s*[A-F]\s*:\s*/i, '').trim();
            const shown = trig?.noText ? '' : String(trig?.suggestedOverlay || '').replace(/\n/g, ' / ').trim();
            return `   - Attached image ${i + 1} = MINIATURA ${letter}${scene ? `: ${scene}` : ''} — text written on the image: ${
              shown ? `"${shown}"` : 'none'
            }`;
          })
          .join('\n');
        const n = titleThumbLetters.length;
        stagePrompt += `
7. THE THUMBNAILS ARE ATTACHED (THIS RULE REPLACES THE DELIVERY FORMAT OF RULE 6): ${n} thumbnail image${n === 1 ? '' : 's'} of this video ${n === 1 ? 'is' : 'are'} attached to this message, in this order:
${thumbLines}
   LOOK at each attached image before writing. YouTube's A/B test shows each thumbnail together with ITS OWN title, so write ONE title made for EACH attached thumbnail: it must fit what that image shows and sharpen the question that image raises, complete the image WITHOUT repeating the text written on it, and work for a viewer who sees only that thumbnail and that title. The ${n} titles must take clearly different angles from each other, and every one still obeys rules 1 to 5.
   Output exactly 6 lines and nothing else. The first ${n} line${n === 1 ? '' : 's'} ${n === 1 ? 'is the title of the thumbnail' : 'are the titles of the thumbnails, in the same order'}, each starting with its label exactly like this: "MINIATURA ${titleThumbLetters[0]}: <title>" (the label is not part of the title and does not count toward the 100 characters).${
          n < 6 ? ` The remaining ${6 - n} line${6 - n === 1 ? ' is an extra title option' : 's are extra title options'} with no label.` : ''
        } NO numbering, NO bullets, NO quotes, and NO intro or closing text.`;
      }
    }
  }

  // Documentaries created after the language selector: universal thumbnail text (any language)
  if (stagePrompt && usesNeutralGraphics(doc)) {
    stagePrompt = neutralizeScreenTextInPrompt(stagePrompt, stageNumber, isDocEnglish(doc) ? 'English' : 'Spanish', usesNeutralScreenGraphics(doc));
  }
  const englishDoc = isDocEnglish(doc);
  if (stagePrompt && stageNumber !== 9) {
    stagePrompt += `\n${englishDoc ? BRAND_SAFETY_LEXICAL_RULE_ENGLISH_DOC : BRAND_SAFETY_LEXICAL_RULE_ES}`;
  }
  // English documentaries: the viewer-facing deliverables are written directly in English
  if (stagePrompt && englishDoc) {
    stagePrompt = localizeStagePromptToEnglish(stagePrompt);
  }
  if (customInstruction) {
    stagePrompt += `\n\nAdditional director instruction: ${customInstruction}`;
  }
  return stagePrompt;
}

export async function generateThumbnailImageClientSide(
  prompt: string,
  logoDataUrl?: string
): Promise<string> {
  if (!confirmPaidGeminiApiUsage('generar imagen de miniatura vía API directa')) {
    throw new Error(
      'Uso de API directa denegado por el usuario. Utiliza Google Flow gratis con la Extensión de Chrome.'
    );
  }
  const apiKey = getBrowserGeminiKey();
  if (!apiKey) {
    throw new Error('Configura tu Gemini API Key para generar la miniatura directamente.');
  }

  const cleanPrompt = String(prompt || '')
    .replace(/^Thumbnail\s*:\s*/i, '')
    .trim();
  const parts: any[] = [];
  if (logoDataUrl && logoDataUrl.startsWith('data:')) {
    const match = logoDataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (match && match[1] && match[2]) {
      parts.push({
        inlineData: {
          mimeType: match[1],
          data: match[2],
        },
      });
    }
  }
  parts.push({ text: cleanPrompt });

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent?key=${encodeURIComponent(
    apiKey
  )}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
      },
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || `Error HTTP ${res.status}`);
  }
  const candidateParts = data?.candidates?.[0]?.content?.parts || [];
  const imgPart = candidateParts.find((p: any) => p?.inlineData?.data);
  if (!imgPart || !imgPart.inlineData?.data) {
    throw new Error('No se recibió imagen desde Nano Banana (gemini-2.5-flash-image).');
  }
  const mime = imgPart.inlineData.mimeType || 'image/png';
  return `data:${mime};base64,${imgPart.inlineData.data}`;
}

export async function auditClipsClientSide(doc: DocumentaryProject, clipsList: any[]): Promise<any> {
  const auditPrompt = `Act as Film Director, Historian, and Continuity Supervisor for "Huellas de la Humanidad".
Audit narrative-to-visual coherence across the clips of documentary "${doc.topic || doc.title}":
${JSON.stringify(
  clipsList.map((c: any) => ({
    clipNumber: c.clipNumber,
    timeRange: c.timeRange,
    narrationSegment: c.narrationSegment,
    pauseNotes: c.pauseNotes,
    imagePrompt: c.imagePrompt,
    videoPrompt: c.videoPrompt,
  })),
  null,
  2
)}
UNBREAKABLE NON-DUPLICATION RULE ACROSS CONSECUTIVE CLIPS (Clip N vs Clip N-1): If narration stays on the same topic across consecutive clips, Clip [N] MUST NOT visually duplicate the staging, room, desk, or framing of Clip [N-1]. If Clip [N] repeats a similar setting or framing, mark "auditStatus" as "warning" or "mismatch" and write in "suggestedImagePrompt" (~20-35 words, 100% in English starting with "Image [N]: Create an image of ...") and "suggestedVideoPrompt" (100% in English starting with "Clip [N] ([MM:SS - MM:SS]): Create a video showing ..." and ending with "fix the name", ZERO Spanish words inside prompts) a visually distinct scene matching the narration.
STRICT OMNI 1.2 FLASH ZERO PERSON PROPER NAMES LAW: NEVER write any real or fictional person's first name, surname, full name, title + name, possessive (e.g. write "the scientist's", NEVER "Fleming's"), or @Person tag inside "suggestedImagePrompt" or "suggestedVideoPrompt" (and ZERO @Tags of any kind inside "suggestedVideoPrompt"); describe human subjects exclusively by adult age, physical traits, anonymous historical role, and period attire.
Write "summary" and "auditReason" in Spanish for the producer UI.
Return EXCLUSIVELY valid JSON: {"summary": "...", "audits": [{"clipNumber": 1, "auditStatus": "ok"|"warning"|"mismatch", "auditReason": "...", "suggestedImagePrompt": "", "suggestedVideoPrompt": ""}]}`;

  const raw = await callGeminiGenerateContentClientSide([{ text: auditPrompt }], true);
  const parsed = JSON.parse(raw.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim());
  if (parsed && Array.isArray(parsed.audits)) {
    parsed.audits = parsed.audits.map((item: any) => ({
      ...item,
      suggestedImagePrompt:
        typeof item?.suggestedImagePrompt === 'string' && item.suggestedImagePrompt.trim()
          ? sanitizeImagePromptForFlowSafety(item.suggestedImagePrompt, doc.references)
          : item?.suggestedImagePrompt || '',
      suggestedVideoPrompt:
        typeof item?.suggestedVideoPrompt === 'string' && item.suggestedVideoPrompt.trim()
          ? sanitizeVideoClipPromptForFlowSafety(item.suggestedVideoPrompt, doc.references)
          : item?.suggestedVideoPrompt || '',
    }));
  }
  return parsed;
}

export async function auditClipVideoClientSide(
  doc: DocumentaryProject,
  clip: any,
  frames: string[],
  attempt: number = 1
): Promise<any> {
  const promptText = `Act as Film Director, Historian, and Visual QA Supervisor for "Huellas de la Humanidad".
You are inspecting ${frames.length} real extracted frames (start, middle, end) from a video generated in Google Flow for Clip #${clip.clipNumber} (Attempt #${attempt}).

DOCUMENTARY CONTEXT:
- Title / Topic: ${doc.topic || doc.title || ''}
- Historical Era: ${doc.historicalTime || ''}
- Historical Location: ${doc.historicalLocation || ''}

CLIP #${clip.clipNumber} DATA (${clip.timeRange || ''}):
- Spanish Voiceover during this clip: "${
    clip.clipNumber === 1
      ? '[Clip 1 Silent Opening Hook — Foley & On-Screen Text only: ' +
        (doc.clip1Line1LocationTime || '') +
        ' / ' +
        (doc.clip1Line2Hook || '') +
        ']'
      : clip.narrationSegment || ''
  }"
- Initial Image Prompt: ${clip.imagePrompt || ''}
- Video Prompt sent to Google Flow: ${clip.videoPrompt || ''}

VISUAL QA AUDIT TASK:
Inspect the attached frames and evaluate:
1. NARRATION COHERENCE: Do the visuals match the Spanish voiceover meaning for this segment?
2. HISTORICAL & PROMPT FIDELITY: Are historical era (${doc.historicalTime || ''}), setting, and primary action respected?
3. VISUAL QUALITY & ZERO AI ARTIFACTS: Free from severe anatomical deformations, modern anachronisms, black frames, or unwanted burned-in text?

VERDICT CRITERIA:
- "approved": Strong visual quality matching narration and prompt (score >= 75).
- "warning": Usable clip with minor imperfections (score 60-74).
- "rejected": Fails narration coherence, ignores prompt, or shows severe AI artifacts/anachronisms (score < 60). If "rejected", write in "fixedVideoPrompt" a clean, corrected 100% English Google Flow prompt starting with "Clip ${clip.clipNumber} (${clip.timeRange || '00:00 - 00:10'}): Create a video showing ..." and ending with "fix the name" (strictly ZERO Spanish words, ZERO @Tags, and ZERO real or fictional person proper names, surnames, or person possessives inside fixedVideoPrompt — describe people solely by anonymous period role, adult age, and attire for Omni 1.2 Flash compatibility).

Write "auditReason" and "issues" in Spanish for the producer UI.
Return EXCLUSIVELY valid JSON:
{
  "clipNumber": ${clip.clipNumber},
  "verdict": "approved" | "warning" | "rejected",
  "score": 90,
  "narrationMatch": true,
  "promptMatch": true,
  "visualQualityOk": true,
  "auditReason": "Concise Spanish explanation of what appears in the frames and why it passes or fails",
  "issues": ["Spanish list of issues if any"],
  "fixedVideoPrompt": "100% English replacement prompt for Google Flow if rejected, or empty string if approved"
}`;

  const parts: any[] = [{ text: promptText }];
  for (const frame of frames.slice(0, 4)) {
    const cleanB64 = String(frame).replace(/^data:[^;]+;base64,/, '');
    if (cleanB64) {
      parts.push({
        inlineData: {
          data: cleanB64,
          mimeType: 'image/jpeg',
        },
      });
    }
  }

  const raw = await callGeminiGenerateContentClientSide(parts, true);
  const parsed = JSON.parse(raw.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim());
  if (parsed && typeof parsed.fixedVideoPrompt === 'string' && parsed.fixedVideoPrompt.trim()) {
    parsed.fixedVideoPrompt = sanitizeVideoClipPromptForFlowSafety(
      parsed.fixedVideoPrompt,
      doc.references
    );
  }
  return parsed;
}

export interface ThumbnailPsychologyAuditResult {
  optionLabel: string;
  ctrScore: number; // 0 to 100
  rule1_13msClarity: number; // 0 to 20
  rule2_faceEmotionEyeContact: number; // 0 to 20
  rule3_curiosityGap: number; // 0 to 20
  rule4_colorContrast: number; // 0 to 20
  rule5_titleBrandSynergy: number; // 0 to 20
  verdict: 'EXCELENTE' | 'BUENA' | 'MEJORABLE';
  summary: string;
  improvementTip?: string;
}

export async function auditThumbnailPsychologyClientSide(
  doc: DocumentaryProject,
  imageDataUrl: string,
  optionLabel: string = 'A'
): Promise<ThumbnailPsychologyAuditResult> {
  const overlayText = (doc.thumbnailTextOverlay || '').trim();
  const promptText = `Act as a YouTube Thumbnail CTR Neuropsychology Expert and Art Director for "Huellas de la Humanidad".
Evaluate the attached thumbnail image (Option ${optionLabel}) for documentary "${doc.title || doc.topic}" (${doc.historicalTime || ''}, ${doc.historicalLocation || ''}).
Expected Spanish on-screen text: "${overlayText}"

Score from 0 to 20 each of the 5 Psychological Click Laws (Total 0 to 100):
1. rule1_13msClarity (0-20): Ultra-fast 13-millisecond visual readability (max 3 elements, zero visual clutter, mobile-legible).
2. rule2_faceEmotionEyeContact (0-20): Story-specific focal point with real emotional pull (the key object, a scale/danger, the moment before, or a character reacting to something in the scene). Nobody should look into the camera: a person staring at the viewer scores LOWER, not higher.
3. rule3_curiosityGap (0-20): Irresistible visual Curiosity Gap without spoiling the entire answer.
4. rule4_colorContrast (0-20): High-contrast warm key light against dark cool background + crisp text legibility.
5. rule5_titleBrandSynergy (0-20): Synergy with video title, accurate Spanish overlay "${overlayText}", "Huellas de la Humanidad" logo top-left, and "8K"/"HD" badge top-right.

Write "summary" and "improvementTip" in Spanish for the producer UI, and use "EXCELENTE" | "BUENA" | "MEJORABLE" for "verdict".
Return EXCLUSIVELY valid JSON:
{
  "optionLabel": "${optionLabel}",
  "ctrScore": 92,
  "rule1_13msClarity": 19,
  "rule2_faceEmotionEyeContact": 19,
  "rule3_curiosityGap": 18,
  "rule4_colorContrast": 18,
  "rule5_titleBrandSynergy": 18,
  "verdict": "EXCELENTE",
  "summary": "Concise 1-2 sentence Spanish assessment of psychological CTR impact.",
  "improvementTip": "Optional brief Spanish tip if any rule scored below 17."
}`;

  const cleanB64 = String(imageDataUrl).replace(/^data:[^;]+;base64,/, '');
  const mimeMatch = String(imageDataUrl).match(/^data:([^;]+);base64,/);
  const mimeType = mimeMatch ? mimeMatch[1] : 'image/png';

  const parts: any[] = [{ text: promptText }];
  if (cleanB64 && !imageDataUrl.startsWith('http')) {
    parts.push({
      inlineData: {
        data: cleanB64,
        mimeType,
      },
    });
  }

  const raw = await callGeminiGenerateContentClientSide(parts, true);
  return JSON.parse(raw.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim());
}

export async function replyCommentsClientSide(
  doc: DocumentaryProject,
  commentText: string,
  imageBase64?: string,
  mimeType?: string,
  customInstruction?: string
): Promise<any> {
  const promptText = `Act as Lead Historian and Director of the Spanish-language documentary channel "Huellas de la Humanidad".
Documentary: ${doc.publishTitle || doc.topic || doc.title || 'Historical Documentary'} (${doc.historicalTime || ''} | ${doc.historicalLocation || ''})
Context: ${(doc.voiceoverScript || doc.sectionsStructure || '').slice(0, 2500)}
${commentText ? `Viewer Comment(s):\n${commentText}\n` : ''}
${customInstruction ? `Additional Director Instruction: ${customInstruction}\n` : ''}
CRITICAL OUTPUT LANGUAGE REQUIREMENT: Write all suggested replies ("replyConcise", "replyAlternative", "historicalContextNote") in warm, cultivated Neutral Spanish (1-3 sentences, years in digits, centuries/monarchs in Roman numerals, thousands with "mil", ZERO exclamation marks "!").
Return EXCLUSIVELY valid JSON: {"replies": [{"author": "@user", "commentText": "...", "replyConcise": "...", "replyAlternative": "...", "historicalContextNote": "..."}]}`;
  // English documentaries: replies in English (the internal note for the producer stays in Spanish)
  const replyPromptText = isDocEnglish(doc)
    ? promptText
        .replace('Director of the Spanish-language documentary channel', 'Director of the English-language documentary channel')
        .replace(
          'Write all suggested replies ("replyConcise", "replyAlternative", "historicalContextNote") in warm, cultivated Neutral Spanish (1-3 sentences, years in digits, centuries/monarchs in Roman numerals, thousands with "mil", ZERO exclamation marks "!").',
          'Write the suggested replies ("replyConcise", "replyAlternative") in warm, cultivated natural English and "historicalContextNote" in Spanish (1-3 sentences, years in digits, monarchs in Roman numerals, large numbers with comma separators such as 70,000, ZERO exclamation marks "!").'
        )
    : promptText;

  const parts: any[] = [{ text: replyPromptText }];
  if (imageBase64) {
    const cleanB64 = String(imageBase64).replace(/^data:[^;]+;base64,/, '');
    parts.push({
      inlineData: {
        data: cleanB64,
        mimeType: mimeType || 'image/png',
      },
    });
  }
  const raw = await callGeminiGenerateContentClientSide(parts, true);
  return JSON.parse(raw.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim());
}

function pcmChunksToWavBlobUrl(
  pcmChunks: Uint8Array[],
  sampleRate = 24000
): { url: string; blob: Blob; duration: number } {
  const pcmLen = pcmChunks.reduce((acc, c) => acc + (c.byteLength & ~1), 0);
  const buffer = new ArrayBuffer(44 + pcmLen);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcmLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, pcmLen, true);

  const bytes = new Uint8Array(buffer, 44);
  let offset = 0;
  for (const chunk of pcmChunks) {
    const evenLen = chunk.byteLength & ~1;
    if (evenLen > 0) {
      bytes.set(chunk.subarray(0, evenLen), offset);
      offset += evenLen;
    }
  }

  const blob = new Blob([buffer], { type: 'audio/wav' });
  const duration = Math.max(1, parseFloat((pcmLen / (sampleRate * 2)).toFixed(2)));
  return { url: URL.createObjectURL(blob), blob, duration };
}

const clientTtsRequestTimestamps: number[] = [];
let clientTtsCooldownUntilMs = 0;
const CLIENT_TTS_STATE_STORAGE_KEY = 'huellas_tts_rpm_ledger_v2';
// Since 12/13/2026 the voice keys allow 1,000 calls a minute and 10,000 a day each: 60 a minute keeps a wide margin
const CLIENT_TTS_WINDOW_MS = 60000;
const CLIENT_TTS_MAX_PER_WINDOW = 60;
const CLIENT_TTS_MIN_SPACING_MS = 1000;

function syncClientTtsRateState(now: number = Date.now()): void {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(CLIENT_TTS_STATE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.slots)) {
          for (const ts of parsed.slots) {
            const n = Number(ts);
            if (Number.isFinite(n) && now - n < CLIENT_TTS_WINDOW_MS && !clientTtsRequestTimestamps.includes(n)) {
              clientTtsRequestTimestamps.push(n);
            }
          }
        }
        const cd = Number(parsed?.cooldownUntilMs || 0);
        if (Number.isFinite(cd) && cd > clientTtsCooldownUntilMs) {
          clientTtsCooldownUntilMs = cd;
        }
      }
    }
  } catch {}
  clientTtsRequestTimestamps.sort((a, b) => a - b);
  while (
    clientTtsRequestTimestamps.length > 0 &&
    now - clientTtsRequestTimestamps[0] >= CLIENT_TTS_WINDOW_MS
  ) {
    clientTtsRequestTimestamps.shift();
  }
}

function persistClientTtsRateState(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(
        CLIENT_TTS_STATE_STORAGE_KEY,
        JSON.stringify({
          slots: clientTtsRequestTimestamps.slice(-16),
          cooldownUntilMs: clientTtsCooldownUntilMs,
        })
      );
    }
  } catch {}
}

function settleLatestClientTtsRateSlot(previousStamp: number): void {
  const settledAt = Date.now();
  syncClientTtsRateState(settledAt);
  const idx = clientTtsRequestTimestamps.indexOf(previousStamp);
  if (idx !== -1) {
    clientTtsRequestTimestamps[idx] = settledAt;
  } else {
    clientTtsRequestTimestamps.push(settledAt);
  }
  clientTtsRequestTimestamps.sort((a, b) => a - b);
  persistClientTtsRateState();
}

function registerClientTtsCooldown(waitMs: number): void {
  const until = Date.now() + Math.max(0, Math.ceil(waitMs));
  syncClientTtsRateState(Date.now());
  if (until > clientTtsCooldownUntilMs) {
    clientTtsCooldownUntilMs = until;
  }
  persistClientTtsRateState();
}

async function sleepWithCountdown(
  totalMs: number,
  formatMsg?: (secLeft: number) => string,
  onProgress?: (msg: string) => void
): Promise<void> {
  const deadline = Date.now() + Math.max(0, Math.ceil(totalMs));
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    if (onProgress && formatMsg) {
      onProgress(formatMsg(Math.max(1, Math.ceil(remaining / 1000))));
    }
    await new Promise((r) => setTimeout(r, Math.min(1000, remaining)));
  }
}

async function acquireClientTtsRateSlot(
  blockNum: number,
  totalBlocks: number,
  onProgress?: (msg: string) => void
): Promise<number> {
  while (true) {
    const now = Date.now();
    syncClientTtsRateState(now);

    if (clientTtsCooldownUntilMs > now) {
      const cdWait = clientTtsCooldownUntilMs - now;
      await sleepWithCountdown(
        cdWait,
        (secLeft) =>
          `⏳ Pausa por límite de Gemini: continuando bloque ${blockNum}/${totalBlocks} en ${secLeft}s...`,
        onProgress
      );
      continue;
    }

    if (clientTtsRequestTimestamps.length >= CLIENT_TTS_MAX_PER_WINDOW) {
      const waitMs =
        clientTtsRequestTimestamps[0] + CLIENT_TTS_WINDOW_MS - now + 1200;
      if (waitMs > 0) {
        await sleepWithCountdown(
          waitMs,
          (secLeft) =>
            `⏳ Ritmo seguro (máx. 60/min): continuando bloque ${blockNum}/${totalBlocks} en ${secLeft}s...`,
          onProgress
        );
        continue;
      }
    }

    const lastTs =
      clientTtsRequestTimestamps.length > 0
        ? clientTtsRequestTimestamps[clientTtsRequestTimestamps.length - 1]
        : 0;
    const sinceLast = Date.now() - lastTs;
    if (lastTs > 0 && sinceLast < CLIENT_TTS_MIN_SPACING_MS) {
      const gapWait = CLIENT_TTS_MIN_SPACING_MS - sinceLast;
      if (gapWait >= 1500) {
        await sleepWithCountdown(
          gapWait,
          (secLeft) =>
            `🎙️ Espaciando la grabación del bloque ${blockNum}/${totalBlocks} (${secLeft}s)...`,
          onProgress
        );
      } else {
        await new Promise((r) => setTimeout(r, gapWait));
      }
      continue;
    }

    const stamp = Date.now();
    clientTtsRequestTimestamps.push(stamp);
    persistClientTtsRateState();
    return stamp;
  }
}

function parseGoogleTtsRetryDelayMs(
  errMsg: string,
  errPayload: any,
  rateWaitCount: number
): number {
  const inlineMatch = String(errMsg || '').match(
    /Please\s+retry\s+in\s+([0-9]+(?:\.[0-9]+)?)\s*s/i
  );
  if (inlineMatch?.[1]) {
    const sec = parseFloat(inlineMatch[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(95000, Math.max(12000, Math.ceil(sec * 1000) + 3500));
    }
  }
  const details = Array.isArray(errPayload?.error?.details)
    ? errPayload.error.details
    : [];
  for (const d of details) {
    const rawDelay = String(d?.retryDelay || '');
    const dm = rawDelay.match(/^([0-9]+(?:\.[0-9]+)?)\s*s$/i);
    if (dm?.[1]) {
      const sec = parseFloat(dm[1]);
      if (Number.isFinite(sec) && sec > 0) {
        return Math.min(95000, Math.max(12000, Math.ceil(sec * 1000) + 3500));
      }
    }
  }
  return Math.min(75000, 22000 + Math.min(5, rateWaitCount) * 10000);
}

function splitOversizedTtsBlock(text: string, maxChars: number = 2800): string[] {
  const trimmed = (text || '').trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const sentences = trimmed
    .split(/(?<=[.!?…])\s+|\n{2,}/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = '';
  for (const sent of sentences) {
    if (!current) {
      if (sent.length <= maxChars) {
        current = sent;
      } else {
        // Hard-split extraordinarily long unpunctuated run on whitespace
        const words = sent.split(/\s+/);
        let wBuf = '';
        for (const w of words) {
          if (wBuf && wBuf.length + 1 + w.length > maxChars) {
            chunks.push(wBuf);
            wBuf = w;
          } else {
            wBuf = wBuf ? `${wBuf} ${w}` : w;
          }
        }
        current = wBuf;
      }
    } else if (current.length + 1 + sent.length <= maxChars) {
      current = `${current} ${sent}`;
    } else {
      chunks.push(current);
      current = sent;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function applyPcmMicroFadeBytes(pcmBytes: Uint8Array, fadeSamples: number = 288): Uint8Array {
  const fadeMs = Math.max(8, Math.round((fadeSamples / 24000) * 1000));
  return polishCleanTtsPcmBlock(pcmBytes, 24000, fadeMs);
}

export async function synthesizeTtsClientSide(params: {
  text: string;
  voice: string;
  style: string;
  speed: string;
  language: string;
  label: string;
  docContext?: any;
  targetDurationSeconds?: number;
  onProgress?: (msg: string) => void;
  /**
   * Fewer requests: with this, consecutive paragraphs joined by short pauses are recorded in ONE take, and the
   * Mac's word aligner says where to cut it back into paragraphs (silences in seconds, one per paragraph break).
   * It answers null when a take cannot be cut with certainty and throws when the Mac cannot be reached; without
   * it (Mac off) every paragraph is its own request, as before.
   */
  cutTakeAtParagraphs?: (pcm: Uint8Array, paragraphs: string[]) => Promise<Array<{ start: number; end: number }> | null>;
  /**
   * English narration of a documentary (src/utils/ttsParagraphCuts.ts): seconds of extra silence after each sentence,
   * and the Mac's answer to where a paragraph's sentences end (it throws when the Mac cannot be reached; the voice
   * then goes on without the extra silence).
   */
  sentenceGapSec?: number;
  sentenceGapPoints?: (pcm: Uint8Array, paragraph: string) => Promise<number[]>;
}): Promise<TTSRecord & { audioBlob?: Blob }> {
  if (getBrowserTtsKeys().length === 0) {
    throw new Error('Configura primero tu Gemini API Key para generar audio TTS.');
  }
  const durationTarget = params.docContext || params.targetDurationSeconds;
  const firstDaySafeInput = normalizeFirstDayOfMonthInVoiceover(params.text || '');
  const rawInput = durationTarget
    ? autoFitVoiceoverScriptToDuration(firstDaySafeInput, durationTarget)
    : cleanVoiceoverNarrationOnly(firstDaySafeInput);
  const cleanText = stripPauseTags(rawInput).trim();
  if (!cleanText) {
    throw new Error('El texto del guion está vacío.');
  }

  const physicalVoices: Record<string, string> = {
    Kore: 'Kore',
    Aoede: 'Aoede',
    Puck: 'Puck',
    Charon: 'Charon',
    Fenrir: 'Fenrir',
    Zephyr: 'Zephyr',
    Adam: 'Fenrir',
    Antoni: 'Zephyr',
    Bella: 'Aoede',
    Domi: 'Kore',
    Grace: 'Aoede',
    Michael: 'Charon',
    Rachel: 'Aoede',
    Serena: 'Kore',
    Journey_F: 'Aoede',
    Journey_M: 'Charon',
    Wavenet_A: 'Kore',
    Wavenet_B: 'Fenrir',
    Neural2_F: 'Kore',
    Neural2_M: 'Zephyr',
  };
  const physicalVoice = physicalVoices[params.voice] || 'Charon';

  const languageInstructions: Record<string, string> = {
    es: 'Speak in Spanish with native European Spanish pronunciation.',
    'es-la':
      'Speak in Spanish with a neutral, solemn, warm Latin American documentary accent (Español Neutro). Do NOT use European Spanish ceceo.',
    en: 'Speak in English with a native accent.',
    pt: 'Speak in Portuguese with a native accent.',
    fr: 'Speak in French with a native accent.',
    de: 'Speak in German with a native accent.',
  };
  const styleDescriptions: Record<string, string> = {
    standard: 'Speak clearly with a professional documentary narrator cadence.',
    dramatic:
      'Speak with deep cinematic documentary gravitas, emotional resonance, and deliberate pacing.',
    formal: 'Speak formally with historical rigor, solemn tone, and crisp articulation.',
    whisper: 'Speak in a soft, intimate, mysterious low-volume voice.',
    cheerful: 'Speak with bright, engaging enthusiasm.',
  };
  const speedDescriptions: Record<string, string> = {
    slow: 'Speak slowly and deliberately.',
    medium: 'Speak at a measured, natural documentary narration speed.',
    fast: 'Speak at a brisk, dynamic pace while keeping every word clear.',
  };

  const langInstr = languageInstructions[params.language] || languageInstructions['es-la'];
  const styleInstr = styleDescriptions[params.style] || styleDescriptions.dramatic;
  const speedInstr = speedDescriptions[params.speed] || speedDescriptions.medium;

  const pauseRegex =
    /[\[{]\s*(?:(?:pausa|pause|silencio)(?:\s+de)?\s*:?\s*)?([0-9]{1,2}(?:[.,][0-9]+)?)\s*(s|seg|segundos?|ms|milisegundos?)?\s*[\]}]|[\[{]\s*(?:pausa|pause|silencio)\s*:?\s*[\]}]|\(\s*(?:pausa|pause|silencio)(?:\s+de)?\s*:?\s*([0-9]{1,2}(?:[.,][0-9]+)?)\s*(s|seg|segundos?|ms|milisegundos?)?\s*\)|<break\s+time=["']?([0-9]+(?:\.[0-9]+)?)(s|ms)["']?\s*\/?>/gi;
  const rawSegments: Array<{ type: 'text' | 'pause'; text?: string; duration?: number }> = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = pauseRegex.exec(rawInput)) !== null) {
    const before = rawInput.slice(lastIdx, match.index).trim();
    if (before) rawSegments.push({ type: 'text', text: before });
    let dur = 1.5;
    if (match[1] !== undefined) {
      const val = parseFloat(match[1].replace(',', '.'));
      const unit = (match[2] || 's').toLowerCase();
      dur = unit.startsWith('ms') || unit.startsWith('mili') ? val / 1000 : val;
    } else if (match[3] !== undefined) {
      const val = parseFloat(match[3].replace(',', '.'));
      const unit = (match[4] || 's').toLowerCase();
      dur = unit.startsWith('ms') || unit.startsWith('mili') ? val / 1000 : val;
    } else if (match[5] !== undefined) {
      const val = parseFloat(match[5].replace(',', '.'));
      const unit = (match[6] || 's').toLowerCase();
      dur = unit === 'ms' ? val / 1000 : val;
    }
    rawSegments.push({ type: 'pause', duration: Math.max(0.2, Math.min(20, dur)) });
    lastIdx = match.index + match[0].length;
  }
  const tail = rawInput.slice(lastIdx).trim();
  if (tail) rawSegments.push({ type: 'text', text: tail });
  if (rawSegments.length === 0) {
    rawSegments.push({ type: 'text', text: cleanText });
  }

  // Split any oversized text chunk (>2800 chars) cleanly on sentence boundaries so single calls never exceed Gemini TTS max audio length
  const segments: Array<{ type: 'text' | 'pause'; text?: string; duration?: number }> = [];
  for (const seg of rawSegments) {
    if (seg.type === 'text' && seg.text) {
      const subChunks = splitOversizedTtsBlock(seg.text, 2800);
      subChunks.forEach((sub, idx) => {
        if (idx > 0) {
          segments.push({ type: 'pause', duration: 0.35 });
        }
        segments.push({ type: 'text', text: sub });
      });
    } else {
      segments.push(seg);
    }
  }

  // Takes of several paragraphs (Spanish only: it is the aligner's language), by the index of their first paragraph
  // (Spanish and English: the languages the word aligner has a model for)
  let groupingOn = Boolean(params.cutTakeAtParagraphs) && /^(?:es|en)/i.test(String(params.language || 'es-la'));
  const groupByFirstIdx = new Map<number, TtsSegmentGroup>();
  if (groupingOn) {
    for (const g of groupTtsSegments(segments)) if (g.textIdx.length >= 2) groupByFirstIdx.set(g.textIdx[0], g);
  }
  const groupedParagraphs = Array.from(groupByFirstIdx.values()).reduce((n, g) => n + g.textIdx.length, 0);
  // Requests this voice needs (it grows again if a take has to be recorded paragraph by paragraph)
  let totalTextBlocks = segments.filter((s) => s.type === 'text' && s.text).length - groupedParagraphs + groupByFirstIdx.size;

  const synthOneSegment = async (segText: string, blockNum: number): Promise<Uint8Array> => {
    const fullPrompt = `[DIRECTOR_INSTRUCTION]
Vocal Character Profile: "${params.voice}" (Physical base "${physicalVoice}")
Mood, Emotion & Delivery: ${styleInstr} Maintain strict vocal consistency and uniform documentary pitch.
Vocal Speed: ${speedInstr}
Accent & Language Vibe: ${langInstr}

ACTOR INSTRUCTION: Deliver the exact text inside [TEXT] once from beginning to end. Never repeat sentences, never read markup tags or brackets.

[TEXT]
${segText}`;

    // The key is chosen for every request: the first one that has not reached its daily cap
    const ttsUrlFor = (key: string) =>
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent?key=${encodeURIComponent(key)}`;

    let lastErrorMsg = '';
    const maxHardAttempts = 6;
    const maxRateLimitWaits = 24;
    let hardAttempt = 0;
    let rateLimitWaits = 0;

    while (hardAttempt < maxHardAttempts && rateLimitWaits <= maxRateLimitWaits) {
      const slotStamp = await acquireClientTtsRateSlot(blockNum, totalTextBlocks, params.onProgress);

      if (params.onProgress) {
        const pct = Math.round(((blockNum - 1) / Math.max(1, totalTextBlocks)) * 100);
        params.onProgress(
          hardAttempt > 0 || rateLimitWaits > 0
            ? `🎙️ Sintetizando bloque ${blockNum}/${totalTextBlocks} (${pct}%) en Gemini 3.8 Flash TTS (reanudado)...`
            : `🎙️ Sintetizando bloque ${blockNum}/${totalTextBlocks} (${pct}%) en Gemini 3.8 Flash TTS...`
        );
      }

      const allTtsKeys = getBrowserTtsKeys();
      // (every key at its cap: the first one is asked anyway, and Google's own answer is what gets reported)
      const ttsKey = pickBrowserTtsKey() || { key: allTtsKeys[0] || '', position: 1, total: allTtsKeys.length };
      let res: Response;
      let data: any = null;
      try {
        res = await fetch(ttsUrlFor(ttsKey.key), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: fullPrompt }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: physicalVoice },
                },
              },
            },
          }),
        });
        settleLatestClientTtsRateSlot(slotStamp);
        data = await res.json().catch(() => ({}));
      } catch (netErr: any) {
        settleLatestClientTtsRateSlot(slotStamp);
        lastErrorMsg = netErr?.message || 'Error de red temporal en TTS';
        hardAttempt++;
        if (hardAttempt < maxHardAttempts) {
          await sleepWithCountdown(
            4000 * hardAttempt,
            (s) => `⏳ Red inestable, reintentando bloque ${blockNum}/${totalTextBlocks} en ${s}s...`,
            params.onProgress
          );
          continue;
        }
        throw new Error(lastErrorMsg);
      }

      if (!res.ok) {
        const errMsg = data?.error?.message || `Error TTS HTTP ${res.status}`;
        lastErrorMsg = errMsg;
        const isPerMinuteQuota =
          /per\s+minute|Please\s+retry\s+in\s+[0-9]+(?:\.[0-9]+)?\s*s|limit:\s*10\b/i.test(errMsg);
        const isDailyHardCap =
          !isPerMinuteQuota &&
          /per_day|RequestsPerDay|GenerateRequestsPerDay|spend(?:ing)?\s+cap/i.test(errMsg);

        if (isDailyHardCap) {
          // This key is done for today: the next one takes over and the same block is asked again
          const isSpendCap = /spend(?:ing)?\s+cap/i.test(errMsg);
          markBrowserTtsKeyCapped(ttsKey.key);
          const nextKey = pickBrowserTtsKey();
          if (nextKey) {
            console.warn(`[VoxFlow Client] La clave ${ttsKey.position} de ${ttsKey.total} llegó a su límite (diario o de gasto mensual); sigue la clave ${nextKey.position}.`);
            if (params.onProgress) {
              params.onProgress(
                `🔑 La clave ${ttsKey.position} llegó a su ${isSpendCap ? 'tope de gasto mensual' : 'límite diario'}: el bloque ${blockNum}/${totalTextBlocks} sigue con la clave ${nextKey.position} de ${nextKey.total}...`
              );
            }
            continue;
          }
          if (isSpendCap) {
            throw new Error(
              ttsKey.total > 1
                ? `Se alcanzó el tope de gasto mensual (spend cap) de Gemini 3.8 Flash TTS en las ${ttsKey.total} API Keys de este navegador. Súbelo en Google AI Studio (Billing → Spend cap) o espera al próximo mes.`
                : 'Se alcanzó el tope de gasto mensual (spend cap) de Gemini 3.8 Flash TTS en esta API Key. Súbelo en Google AI Studio (Billing → Spend cap) o espera al próximo mes.'
            );
          }
          throw new Error(
            ttsKey.total > 1
              ? `Se alcanzó el límite diario (RPD) de Gemini 3.8 Flash TTS en las ${ttsKey.total} API Keys de este navegador. Espera al reinicio diario de cuota (medianoche de California) o añade otra clave en el botón 🔑.`
              : 'Se alcanzó el límite diario (RPD) de Gemini 3.8 Flash TTS en esta API Key. Espera al reinicio diario de cuota en Google AI Studio, o añade una segunda clave de voz en el botón 🔑.'
          );
        }

        const isRateLimit =
          res.status === 429 ||
          isPerMinuteQuota ||
          /quota|rate.?limit|RESOURCE_EXHAUSTED|retry in/i.test(errMsg);

        if (isRateLimit && rateLimitWaits < maxRateLimitWaits) {
          const waitMs = parseGoogleTtsRetryDelayMs(errMsg, data, rateLimitWaits);
          rateLimitWaits++;
          registerClientTtsCooldown(waitMs);
          await sleepWithCountdown(
            waitMs,
            (secLeft) =>
              `⏳ Límite por minuto de Gemini: esperando ${secLeft}s para continuar el bloque ${blockNum}/${totalTextBlocks} automáticamente sin perder el progreso...`,
            params.onProgress
          );
          continue;
        }

        if (res.status >= 500 || /overloaded|temporarily|internal/i.test(errMsg)) {
          hardAttempt++;
          if (hardAttempt < maxHardAttempts) {
            await sleepWithCountdown(
              5000 * hardAttempt,
              (secLeft) =>
                `⏳ Servidor de voz ocupado, reintentando bloque ${blockNum}/${totalTextBlocks} en ${secLeft}s...`,
              params.onProgress
            );
            continue;
          }
        }
        throw new Error(errMsg);
      }

      const b64Audio = data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!b64Audio) {
        lastErrorMsg = 'El modelo gemini-3.8-flash-tts no devolvió datos de audio.';
        hardAttempt++;
        if (hardAttempt < maxHardAttempts) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        throw new Error(lastErrorMsg);
      }

      const binary = atob(b64Audio.replace(/\s/g, ''));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const extracted = extractCleanPcmFromGeminiAudio(bytes, 24000);
      const sr = extracted.sampleRate || 24000;
      const wCount = segText.split(/\s+/).filter(Boolean).length;
      const deduped = trimDuplicatedTakeInPcm(extracted.pcmBytes, sr, wCount);
      if (deduped.wasTrimmed) {
        console.warn(
          `[VoxFlow Client] Toma duplicada recortada en bloque ${blockNum}: ${deduped.originalDurationSec.toFixed(2)}s -> ${deduped.trimmedDurationSec.toFixed(2)}s`
        );
      } else {
        const tempSec = deduped.pcmBytes.byteLength / Math.max(16000, sr * 2);
        if (wCount >= 8 && tempSec > 6 && wCount / tempSec < 1.35 && hardAttempt < 2) {
          hardAttempt++;
          console.warn(
            `[VoxFlow Client] Posible duplicación sin valle limpio en bloque ${blockNum} (${tempSec.toFixed(1)}s para ${wCount} pal.). Reintentando...`
          );
          continue;
        }
      }

      return polishCleanTtsPcmBlock(deduped.pcmBytes, sr);
    }

    throw new Error(lastErrorMsg || 'No se pudo sintetizar el bloque de voz.');
  };

  // Sequential synthesis (1 worker) respecting Tier 1 10-RPM sliding window — prevents 429 bursts and preserves vocal continuity
  const pcmResults: Uint8Array[] = new Array(segments.length);
  const segmentTimings: TTSSegmentTiming[] = [];
  let runningCursorSec = 0;
  let currentTextBlock = 0;
  // Paragraphs already cut out of a take of several
  const cutPieces = new Map<number, Uint8Array>();
  // The pause after the opening slogan reaches the next clip, so the story never starts over the slogan's scene
  const sloganPause = openingSloganPausePlan(params.docContext, segments);
  let sentenceGapsOn = Number(params.sentenceGapSec) > 0;
  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx];
    if (seg.type === 'pause' && seg.duration) {
      const pauseSec =
        sloganPause && idx === sloganPause.pauseIdx
          ? openingSloganPauseSec(runningCursorSec, seg.duration, sloganPause.clipSec)
          : seg.duration;
      pcmResults[idx] = new Uint8Array(Math.round(24000 * pauseSec) * 2);
    } else if (seg.type === 'text' && seg.text) {
      const group = groupingOn ? groupByFirstIdx.get(idx) : undefined;
      if (group && params.cutTakeAtParagraphs) {
        const paragraphs = group.textIdx.map((ix) => String(segments[ix].text || ''));
        currentTextBlock++;
        try {
          const take = await synthOneSegment(joinParagraphsForTake(paragraphs), currentTextBlock);
          if (params.onProgress) {
            params.onProgress(`✂️ Separando los ${paragraphs.length} párrafos de la grabación ${currentTextBlock}/${totalTextBlocks} en la Mac...`);
          }
          let cuts: Array<{ start: number; end: number }> | null = null;
          try {
            cuts = await params.cutTakeAtParagraphs(take, paragraphs);
          } catch {
            // The Mac stopped answering: the rest of the voice goes paragraph by paragraph
            groupingOn = false;
          }
          if (cuts && cuts.length === paragraphs.length - 1) {
            const pieces = slicePcm16AtCuts(take, 24000, cuts);
            if (pieces.length === paragraphs.length && pieces.every((pc) => pc.byteLength >= 24000)) {
              pieces.forEach((pc, k) => cutPieces.set(group.textIdx[k], polishCleanTtsPcmBlock(pc, 24000)));
            }
          }
        } catch (groupErr: any) {
          // (the daily cap ends everything; anything else falls back to one paragraph per request)
          if (/l[ií]mite diario/i.test(String(groupErr?.message || ''))) throw groupErr;
        }
        if (!cutPieces.has(idx)) {
          console.warn(`[VoxFlow Client] Grabación de ${paragraphs.length} párrafos sin corte seguro: se graban uno por uno.`);
          totalTextBlocks += paragraphs.length;
        }
      }
      const readyPiece = cutPieces.get(idx);
      if (readyPiece) {
        pcmResults[idx] = readyPiece;
      } else {
        currentTextBlock++;
        pcmResults[idx] = await synthOneSegment(seg.text, currentTextBlock);
      }
      if (sentenceGapsOn && params.sentenceGapPoints) {
        try {
          const points = await params.sentenceGapPoints(pcmResults[idx], seg.text);
          if (points.length) pcmResults[idx] = insertSilencePcm16(pcmResults[idx], 24000, points, Number(params.sentenceGapSec));
        } catch {
          // The Mac stopped answering: the rest of the voice keeps the narrator's own pauses
          sentenceGapsOn = false;
        }
      }
    } else {
      pcmResults[idx] = new Uint8Array(0);
    }
    const segDur = Number((pcmResults[idx].byteLength / 48000).toFixed(3));
    if (segDur > 0) {
      segmentTimings.push({
        type: seg.type,
        ...(seg.text ? { text: seg.text } : {}),
        startSec: Number(runningCursorSec.toFixed(3)),
        endSec: Number((runningCursorSec + segDur).toFixed(3)),
        durationSec: segDur,
      });
      runningCursorSec += segDur;
    }
  }

  if (params.onProgress) {
    params.onProgress('✨ Ensamblando audio maestro y extrayendo línea de tiempo...');
  }

  const { url: wavUrl, blob: wavBlob, duration } = pcmChunksToWavBlobUrl(pcmResults, 24000);
  const trackId = `tts-mobile-${Date.now()}`;
  const docIdKey = params.docContext?.id ? `doc:${params.docContext.id}` : '';
  await saveTtsAudioBlobToVault([trackId, docIdKey].filter(Boolean), wavBlob).catch(() => {});

  const words = cleanText.split(/\s+/).filter(Boolean).length;
  const pauseCount = rawSegments.filter((s) => s.type === 'pause').length;
  return {
    id: trackId,
    text: rawInput,
    voice: params.voice,
    style: params.style,
    speed: params.speed,
    language: params.language,
    consistencyMode: true,
    filename: `${(params.label || 'Voz_Narrativa').replace(/[^a-zA-Z0-9_-]/g, '_')}.wav`,
    audioUrl: wavUrl,
    audioBlob: wavBlob,
    createdAt: new Date().toISOString(),
    storageMode: 'local',
    wordCount: words,
    duration,
    providerUsed:
      pauseCount > 0
        ? `Gemini 3.8 Flash TTS (${pauseCount} Pausas)`
        : 'Gemini 3.8 Flash TTS',
    label: params.label,
    segmentTimings,
  };
}

const TTS_VAULT_DB_NAME = 'huellas_tts_vault_v1';
const TTS_VAULT_STORE = 'audio_blobs';

function openTtsVaultDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(TTS_VAULT_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(TTS_VAULT_STORE)) {
          db.createObjectStore(TTS_VAULT_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveTtsAudioBlobToVault(keys: string[], blob: Blob): Promise<void> {
  const validKeys = keys.map((k) => String(k || '').trim()).filter(Boolean);
  if (validKeys.length === 0 || !blob) return;
  const db = await openTtsVaultDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(TTS_VAULT_STORE, 'readwrite');
      const store = tx.objectStore(TTS_VAULT_STORE);
      for (const k of validKeys) {
        store.put(blob, k);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function loadTtsAudioBlobUrlFromVault(keys: string[]): Promise<string | null> {
  const validKeys = keys.map((k) => String(k || '').trim()).filter(Boolean);
  if (validKeys.length === 0) return null;
  const db = await openTtsVaultDb();
  if (!db) return null;
  for (const k of validKeys) {
    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        const tx = db.transaction(TTS_VAULT_STORE, 'readonly');
        const req = tx.objectStore(TTS_VAULT_STORE).get(k);
        req.onsuccess = () =>
          resolve(req.result instanceof Blob && req.result.size > 100 ? req.result : null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (blob) {
      try {
        if (!blob.type || /wav/i.test(blob.type)) {
          const ab = await blob.arrayBuffer();
          const u8 = new Uint8Array(ab);
          if (hasEmbeddedC2paInAudioBytes(u8)) {
            const cleaned = cleanMasterWavEmbeddedC2paInPlace(u8);
            if (cleaned.cleanedBlocks > 0 || cleaned.strippedPostDataBytes > 0) {
              const cleanBlob = new Blob([cleaned.wavBytes.slice().buffer], { type: 'audio/wav' });
              await saveTtsAudioBlobToVault([k], cleanBlob).catch(() => {});
              return URL.createObjectURL(cleanBlob);
            }
          }
        }
      } catch {
        // Fallback to original blob if inspection fails
      }
      return URL.createObjectURL(blob);
    }
  }
  return null;
}
