import React, { useState, useEffect, useRef, useMemo } from 'react';
import { ViralColaVideosPanel } from './ViralColaVideosPanel';
import { HASHTAG_COUNT, SAVED_HASHTAG_MAX, limitHashtags } from '../utils/hashtags';
import {
  computeViralClipCuts,
  computeViralPieceHolds,
  buildViralLocalWords,
  viralSourceToClipTime,
  viralClipTimeToSource,
  viralSourceSecToClipSec,
  viralCutTimes,
  normalizeViralSegments,
  viralSegmentsDurationSec,
  timelineToMasterTime,
  buildViralCaptionChunks,
  cleanViralCaptionWord,
  viralCaptionWords,
  viralCaptionMaxChars,
  viralCaptionLineShrink,
  VIRAL_CLIP_SPEEDS,
  normalizeViralClipSpeed,
} from '../utils/viralClipCuts';
import {
  Sparkles,
  Film,
  Upload,
  Play,
  Pause,
  Download,
  Check,
  Copy,
  RefreshCw,
  Sliders,
  FolderOpen,
  Globe,
  MessageSquare,
  Send,
  CheckCircle2,
  Clock,
  Volume2,
  Wand2,
} from 'lucide-react';
import { DocumentaryProject } from '../types';
import { CHANNEL_SLOGAN, isDocEnglish } from '../utils/docLanguage';
import { jsonInAnswer } from '../utils/geminiJson';
import {
  reportViralPublishedCount,
  reportViralTrailerPublished,
  refreshViralPublishedNow,
  useDocsByLastViralPublished,
  useViralFullyPublishedDocIds,
  viralLastPublishedAt,
} from '../utils/viralPublishedSummary';
import { ViralPosterTitle, useViralPosterFontPx, viralPosterTextHeightPx } from './ViralPosterTitle';
import { ViralTitleStage } from './ViralTitleStage';
import { ViralGraphicsStage } from './ViralGraphicsStage';
import { browserGraphicMeasure, useDocGraphicFontsReady } from './DocGraphicsLayer';
import { docGraphicsDesignOf, withDocGraphicsDesignMeasure } from '../utils/docGraphicsDesign';
import { viralClipsGraphicsDesign, viralStyleWithDocDesign, viralTitleFollowsDocDesign } from '../utils/sharedDocDesign';
import { ViralCaptionLine } from './ViralCaptionLine';
import { DOC_GRAPHIC_KIND_LABEL, resolveSpokenAnchors, sanitizeDocGraphics, type DocGraphic } from '../utils/docGraphics';
import {
  VIRAL_GRAPHIC_SKIP_LABEL,
  buildViralGraphicsTranslationRequest,
  graphicTouchesClip,
  readViralGraphicsTranslation,
  localizeViralGraphics,
  planViralClipGraphics,
  type ViralGraphicTextsById,
  viralCaptionHeightFrac,
  viralTranscriptAsCaptions,
  type ViralGraphicsPlan,
} from '../utils/viralGraphics';
import { ViralCoverPicker, type ViralCoverCandidate } from './ViralCoverPicker';
import {
  VIRAL_TITLE_LOOK,
  splitViralTitleLines,
  buildViralSmallTitleLines,
  computeViralTitleTimeline,
  viralTitleMaxBottomFrac,
  computeViralBigTitleTopFrac,
  type ViralFaceBox,
} from '../utils/viralTitle';
import {
  VIRAL_CAPTION_ANIM,
  VIRAL_CAPTION_ANIMS,
  VIRAL_CAPTION_BOX_PAD_CAPS,
  VIRAL_CAPTION_EDGES,
  VIRAL_CAPTION_FONTS,
  VIRAL_CAPTION_REF_CAP_EM,
  VIRAL_CAPTION_SIZES,
  VIRAL_PLAIN_STYLE,
  VIRAL_OUTLINES,
  VIRAL_PALETTES,
  VIRAL_SHADOWS,
  VIRAL_TEXTURES,
  VIRAL_TITLE_ANIMS,
  VIRAL_TITLE_FONTS,
  VIRAL_TITLE_SHRINKS,
  buildViralStyleRequest,
  makeViralStyleUnique,
  normalizeViralStyle,
  viralCaptionDimHex,
  viralCaptionEdgeHex,
  viralCaptionEdgeSpec,
  viralCaptionSizeFactor,
  viralFontById,
  viralInkOn,
  viralStyleSignature,
  viralTitleShrinkSpec,
  type ViralDocStyle,
} from '../utils/viralStyle';
import { useViralFontTick, viralFontCssFamily, viralFontCssWeight, viralFontMetrics } from '../utils/viralFonts';
import { isHuellasExtensionDetected, sendCommandToWebBridge } from '../utils/webStudioBridge';
import { ViralOriginalPanel } from './ViralOriginalPanel';
import { ViewerReviewCard } from './ViewerReviewCard';
import { ViralTrailerPanel, trailerNumber, type TrailerPublishedMark, type TrailerSlot, type TrailerSummary } from './ViralTrailerPanel';
import { FormatExplorerPanel } from './FormatExplorerPanel';
import { PovContemplativePanel } from './PovContemplativePanel';
import { ViralDownloadedBadge, ViralPublishedIconsSummary, ViralPublishedNetworkPicker } from './ViralSocialBadges';
import { normalizePublishedNetworks, type ViralSocialNetwork } from '../utils/viralPublishNetworks';
import { getBrowserGitHubToken, GITHUB_OWNER, GITHUB_REPO, GITHUB_BRANCH } from '../utils/cloudSync';
import { archiveOnScreenCredit, usedArchiveImages } from '../utils/archiveImages';
import {
  adaptViralClipTimesToLang,
  cleanViralClipLangTexts,
  VIRAL_CLIP_LANG_TEXT_KEYS,
  VIRAL_DESCRIPTION_CTA_UNIVERSAL_BY_LANG,
  VIRAL_LANG_FLAG,
  VIRAL_LANG_LABEL,
  VIRAL_LANGS,
  VIRAL_NOTICE_LINES,
  VIRAL_TAP_HERE_TEXTS_EN,
  viralLangOf,
  type ViralClipLangTexts,
  type ViralLang,
} from '../utils/viralLang';
import { properNamesRule } from '../utils/translationRules';
import { lengthenViralClipToMin, VIRAL_CLIP_SHORT_SEC } from '../utils/viralMinDuration';
import {
  getMediaBridgeSnapshot,
  getOrderedMediaBridgeBases,
  isLocalMediaRuntimeOrigin,
  refreshLiveMacMediaTunnelUrl,
  subscribeMediaBridge,
  withTunnelAccessParam,
} from '../utils/mediaBridge';

/** Número de "etapa" con el que viaja el pedido de Viral Clips a Gemini Web: nunca es el resultado de una etapa. */
export const VIRAL_CLIPS_GEMINI_STAGE = 970;

/** Origen del servidor de la Mac cuando la página no se sirve desde ella (iPhone / GitHub Pages); '' en la Mac. */
function getViralServerOrigin(): string {
  if (typeof window === 'undefined' || isLocalMediaRuntimeOrigin()) return '';
  const origin = String(getMediaBridgeSnapshot().activeOrigin || getOrderedMediaBridgeBases()[0] || '').replace(/\/+$/, '');
  return origin && origin !== window.location.origin ? origin : '';
}
/** Dirección de una ruta /api del servidor de la Mac, válida también desde el iPhone. */
function viralApi(pathname: string): string {
  return `${getViralServerOrigin()}${pathname}`;
}
/** Dirección de un video o archivo servido por la Mac, válida también desde el iPhone. */
function viralMedia(url: string | undefined | null): string {
  const clean = String(url || '');
  if (!clean || !clean.startsWith('/')) return clean;
  return withTunnelAccessParam(`${getViralServerOrigin()}${clean}`);
}

export interface WordTimestamp {
  word: string;
  start: number;
  end: number;
}

export interface TranscriptSegmentItem {
  start: number;
  end: number;
  text: string;
  words?: WordTimestamp[];
}

export interface ViralClipSuggestion {
  id: string;
  rank: number;
  title: string;
  viralityScore: number;
  scoreBreakdown: {
    hook: number;
    retention: number;
    emotion: number;
    completeness: number;
  };
  viralityReason: string;
  /** Old lists may still say 'hook_teaser': the hook teaser was removed, every clip plays its pieces in order */
  structureMode?: 'continuous' | 'hook_teaser';
  /** First and last second used by the clip (bounds of its pieces) */
  startSec: number;
  endSec: number;
  /** Length of the exported clip (sum of its pieces) */
  durationSec: number;
  /** Pieces of the documentary in order (the parts in between are skipped); none = one continuous piece */
  segments?: Array<{ startSec: number; endSec: number }>;
  hookTeaserStartSec?: number;
  hookTeaserEndSec?: number;
  hookBannerText: string;
  socialCaption: string;
  hashtags: string;
  /** Comment to pin under the post: a question that invites replies about the clip's topic */
  pinnedComment?: string;
  /** When "published" was last changed for this clip (ms): older marks from other devices do not override it */
  publishedChangedAt?: number;
  /** Clip second of the cover frame chosen by hand (absent = the one the page proposes) */
  coverSec?: number;
  /**
   * The same chosen frame as a second of the documentary (12/10/2026): the clip's pieces can change after the
   * choice (lengthened to one minute, moved to the other language's sentences), and a clip second then points at
   * another frame; the export looks for this one on its own pieces
   */
  coverDocSec?: number;
  /** The documentary's graphics (dates, names, stamps...) are left out of this clip */
  graphicsOff?: boolean;
  /** Captions switched off for this clip (preview and saved MP4) */
  captionsOff?: boolean;
  /**
   * The clip's language (12/09/2026; absent: Spanish). Its own fields (title, hookBannerText, socialCaption,
   * hashtags, pinnedComment) always hold the texts of this language; `textsByLang` keeps both, and the selector
   * swaps them. The documentary's own language uses its voice; the other one, Etapa 11's track.
   */
  lang?: ViralLang;
  textsByLang?: Partial<Record<ViralLang, ViralClipLangTexts>>;
  /** Graphics switched off one by one for this clip (their ids) */
  hiddenGraphicIds?: string[];
  /** Marked by hand once the clip is posted; saved with the list, so it shows on the Mac and on the iPhone */
  published?: boolean;
  publishedAt?: string;
  /** Social networks where this clip has been published (Facebook, Instagram, TikTok, Rumble) */
  publishedNetworks?: ViralSocialNetwork[];
  transcriptExcerpt: string;
  words: WordTimestamp[];
  /** Where the words' times come from: the final video's subtitles ("real") or a spread by length ("estimated") */
  wordsSource?: 'real' | 'estimated';
  reframeMode: 'center_fill' | 'fit_blur' | 'auto_pan';
  focusX: number;
  captionStyle: 'yellow_white' | 'opus_gold' | 'hormozi_green' | 'viral_box' | 'huellas_cinema';
  renderedReelUrl?: string;
  savedDocFolderPath?: string;
  /** In the copy of the texts read with the Mac off (it carries no file paths): the clip's MP4 was saved */
  downloaded?: boolean;
  /** Rendered original viral video (new script, scenes & music) attached dynamically by the server */
  originalVideo?: {
    title: string;
    durationSec: number;
    lang: ViralLang;
    builtAt: number;
    url: string;
    lightUrl?: string;
    ofThisRecipe?: boolean;
    savedInDocFolder?: boolean;
  };
  /** Who picked this clip: Gemini Web or the local engine (lists saved before this field count as local). */
  origin?: 'gemini' | 'local';
}

/** True when the page is not running on the Mac itself (iPhone / GitHub Pages through the tunnel). */
const isRemoteViralDevice =
  typeof window !== 'undefined' && !/^(localhost|127\.0\.0\.1|\[::1\])$/i.test(window.location.hostname);

/** Single universal closing paragraph for every clip and trailer description across all networks. */
const VIRAL_DESCRIPTION_CTA_DEFAULT = VIRAL_DESCRIPTION_CTA_UNIVERSAL_BY_LANG.es;

// "Published" marks made while the Mac is off. The page writes them straight to GitHub
// (docs/data/viral_published_<docId>.json), so every device sees them and the Mac picks them up when it is
// back. If GitHub cannot be reached at that moment, the mark waits on this device and is sent later.
// A mark only replaces what a clip has when it is newer than the clip's own last change (`publishedChangedAt`).
const VIRAL_PUBLISHED_QUEUE_KEY = 'huellas_viral_published_queue_v1';
/** Reserved clip id under which each of the documentary's trailers is marked (they are not in the clip list). */
const viralTrailerMarkId = (slot: TrailerSlot): string => (slot === 1 ? '__trailer__' : `__trailer__${slot}`);
// (12/18/2026) four trailers: 3 «Tú estás ahí» and 4 «El misterio» join the two of before
// (12/28/2026) 5: «Línea del tiempo», the second trailer of every documentary. It has a place of its own, apart from the
// second «Épico» some have in 2, and is shown in second place, as «Tráiler 2»
const TRAILER_SLOTS: TrailerSlot[] = [1, 2, 5, 3, 4];
const TRAILER_TAB_NAME: Record<TrailerSlot, string> = { 1: '', 2: '', 3: 'Tú estás ahí', 4: 'El misterio', 5: 'Línea del tiempo' };
const TRAILER_TEMPLATE_LABEL: Record<string, string> = { epic: 'Épico', timeline: 'Línea del tiempo', pov: 'Tú estás ahí', mystery: 'El misterio' };
interface ViralPublishedMark {
  published: boolean;
  publishedAt?: string;
  publishedNetworks?: ViralSocialNetwork[];
  /** When the mark was made (ms) */
  at?: number;
}
type ViralPublishedMarks = Record<string, ViralPublishedMark>;
type ViralPublishedQueue = Record<string, ViralPublishedMarks>;
function readViralPublishedQueue(): ViralPublishedQueue {
  try {
    const q = JSON.parse(localStorage.getItem(VIRAL_PUBLISHED_QUEUE_KEY) || '{}');
    return q && typeof q === 'object' ? q : {};
  } catch {
    return {};
  }
}
function writeViralPublishedQueue(q: ViralPublishedQueue) {
  try {
    localStorage.setItem(VIRAL_PUBLISHED_QUEUE_KEY, JSON.stringify(q));
  } catch {}
}
/** A mark the Mac (or GitHub) already has stops waiting on this device. */
function dropViralPublishedFromQueue(docId: string, clipId: string, at: number) {
  const q = readViralPublishedQueue();
  const waiting = q[docId];
  if (!waiting || !waiting[clipId] || (Number(waiting[clipId].at) || 0) > at) return;
  delete waiting[clipId];
  if (Object.keys(waiting).length === 0) delete q[docId];
  writeViralPublishedQueue(q);
}
// The clip chosen last in each documentary is also remembered on this device. With the Mac off there is
// nowhere else to keep it (the list is then a read-only copy from GitHub), so the list used to open on its
// first clip every time; the choice goes to the Mac as soon as it answers again.
const VIRAL_LAST_CLIP_KEY = 'huellas_viral_last_clip_v1';
interface ViralLastClip {
  id: string;
  /** When it was chosen (ms); 0 when not known */
  at: number;
}
function readViralLastClip(docId: string): ViralLastClip | null {
  try {
    const all = JSON.parse(localStorage.getItem(VIRAL_LAST_CLIP_KEY) || '{}');
    const entry = all && typeof all === 'object' ? all[docId] : null;
    return entry && typeof entry.id === 'string' && entry.id ? { id: entry.id, at: Number(entry.at) || 0 } : null;
  } catch {
    return null;
  }
}
function writeViralLastClip(docId: string, id: string, at: number) {
  if (!docId || !id) return;
  try {
    const all = JSON.parse(localStorage.getItem(VIRAL_LAST_CLIP_KEY) || '{}');
    const map = all && typeof all === 'object' && !Array.isArray(all) ? all : {};
    map[docId] = { id, at: Number(at) || 0 };
    localStorage.setItem(VIRAL_LAST_CLIP_KEY, JSON.stringify(map));
  } catch {}
}
// Where Viral Clips was left in each documentary (12/10/2026): its clips or one of its two trailers. Kept on this
// device (for when the Mac is off) and on the Mac (/api/viral-clips/last-view, for the other devices); the newest wins.
type ViralView = 'clips' | 'trailer-1' | 'trailer-2' | 'trailer-3' | 'trailer-4' | 'trailer-5';
const VIRAL_LAST_VIEW_KEY = 'huellas_viral_last_view_v1';
const isViralView = (v: unknown): v is ViralView =>
  v === 'clips' || v === 'trailer-1' || v === 'trailer-2' || v === 'trailer-3' || v === 'trailer-4' || v === 'trailer-5';
const trailerViewOf = (slot: TrailerSlot): ViralView => `trailer-${slot}` as ViralView;
function readViralLastView(docId: string): { view: ViralView; at: number } | null {
  try {
    const entry = JSON.parse(localStorage.getItem(VIRAL_LAST_VIEW_KEY) || '{}')?.[docId];
    return entry && isViralView(entry.view) ? { view: entry.view, at: Number(entry.at) || 0 } : null;
  } catch {
    return null;
  }
}
function writeViralLastView(docId: string, view: ViralView, at: number) {
  if (!docId) return;
  try {
    const all = JSON.parse(localStorage.getItem(VIRAL_LAST_VIEW_KEY) || '{}');
    const map = all && typeof all === 'object' && !Array.isArray(all) ? all : {};
    map[docId] = { view, at };
    localStorage.setItem(VIRAL_LAST_VIEW_KEY, JSON.stringify(map));
  } catch {}
}
// Every time a documentary's clips are opened, the clip after the one marked as published last is selected (the
// user's order, 12/07/2026): the next one to publish. Past the end of the list, the first one still unpublished.
// '' when none is published yet, or all are: then the clip chosen last is kept.
function nextClipAfterLastPublished(clips: any[]): string {
  const list = Array.isArray(clips) ? clips : [];
  let lastIdx = -1;
  let lastAt = -1;
  list.forEach((c, i) => {
    if (!c?.published) return;
    const at = Number(c?.publishedChangedAt) || Date.parse(String(c?.publishedAt || '')) || 0;
    // Same moment (or none known): the one lower in the list
    if (at >= lastAt) {
      lastAt = at;
      lastIdx = i;
    }
  });
  if (lastIdx < 0) return '';
  for (let i = lastIdx + 1; i < list.length; i++) if (!list[i]?.published) return String(list[i].id || '');
  for (let i = 0; i < lastIdx; i++) if (!list[i]?.published) return String(list[i].id || '');
  return '';
}
// The Mac did not answer the last time it was asked (while this page has been open): the next documentary
// opened shows its copy from GitHub at once instead of after two failed tries. The Mac is still asked.
let viralMacSeemsOff = false;
// The Mac gets a new address every time it wakes up, and publishes it about half a minute later. A page that
// was opened while the Mac was off only knows the old one: asking it again never works. So while the Mac does
// not answer, the page looks for the new address: at once when the published copy of the address changes (a
// small file of this same site, read on every try), and otherwise every 30 s during the first 5 minutes and
// every 5 minutes after that (that search also asks GitHub directly, which allows few requests per hour).
let viralMacSearchAt = 0;
let viralMacCheckAt = 0;
let viralMacAddressSeen = '';
let viralMacMissSince = 0;
/** Looks for the Mac's current address when it is due (or `force`). True when the Mac was found. */
async function viralLookForMac(force = false): Promise<boolean> {
  if (typeof window === 'undefined' || isLocalMediaRuntimeOrigin()) return false;
  if ((window.location.hostname || '').endsWith('.trycloudflare.com')) return false;
  const now = Date.now();
  if (!force && now - viralMacCheckAt < 2500) return false;
  viralMacCheckAt = now;
  if (!viralMacMissSince) viralMacMissSince = now;
  let seen = '';
  try {
    const r = await fetch(`${import.meta.env.BASE_URL}data/flow_pc_tunnel.enc.json?t=${now}`, { cache: 'no-store' });
    const j = r.ok ? await r.json() : null;
    if (j) seen = `${j.updatedAt || ''}|${String(j.studioBridge?.ctB64 || j.ctB64 || '').slice(0, 24)}`;
  } catch {}
  const changed = Boolean(seen) && seen !== viralMacAddressSeen;
  if (changed) viralMacMissSince = now;
  const everyMs = now - viralMacMissSince < 5 * 60000 ? 30000 : 5 * 60000;
  if (!force && !changed && now - viralMacSearchAt < everyMs) return false;
  viralMacSearchAt = now;
  if (seen) viralMacAddressSeen = seen;
  const found = await refreshLiveMacMediaTunnelUrl({ force: true, allowRelayWake: true }).catch(() => '');
  return Boolean(found);
}
/**
 * Sends one mark straight to the Mac, in a small request of its own that goes on even if the page is left
 * right away (a phone switches app as soon as the clip is marked). True when the Mac kept it.
 */
async function sendViralPublishedMarkToMac(docId: string, clipId: string, mark: ViralPublishedMark): Promise<boolean> {
  try {
    const resp = await fetch(viralApi('/api/viral-clips/published-mark'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({
        docId,
        clipId,
        published: mark.published,
        publishedAt: mark.publishedAt,
        ...(Array.isArray(mark.publishedNetworks) ? { publishedNetworks: mark.publishedNetworks } : {}),
        at: mark.at,
      }),
    });
    const data = resp.ok ? await resp.json().catch(() => null) : null;
    return Boolean(data?.ok);
  } catch {
    return false;
  }
}
/** The clips with the given marks applied (only marks newer than the clip's own last change). */
function applyViralPublishedMarks<T extends { id: string }>(clips: T[], marks?: ViralPublishedMarks | null): T[] {
  if (!marks) return clips;
  let changed = false;
  const next = clips.map((c) => {
    const m = marks[c.id];
    const markAt = Number(m?.at) || 1;
    if (!m || markAt <= (Number((c as any).publishedChangedAt) || 0)) return c;
    changed = true;
    const nets = normalizePublishedNetworks(m.publishedNetworks);
    const pub = Boolean(m.published) || nets.length > 0;
    return {
      ...c,
      published: pub,
      publishedAt: pub ? m.publishedAt : undefined,
      publishedNetworks: pub && nets.length > 0 ? nets : undefined,
      publishedChangedAt: markAt,
    };
  });
  return changed ? next : clips;
}
const viralPublishedRepoPath = (docId: string) =>
  `docs/data/viral_published_${String(docId).replace(/[^a-zA-Z0-9_-]+/g, '_')}.json`;
/** Marks kept on GitHub for a documentary (null when they cannot be read). */
async function fetchViralPublishedMarksFromGitHub(
  docId: string
): Promise<{ marks: ViralPublishedMarks; sha?: string } | null> {
  try {
    const token = getBrowserGitHubToken();
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
    if (token) headers.Authorization = `token ${token}`;
    const resp = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${viralPublishedRepoPath(docId)}?ref=${GITHUB_BRANCH}&t=${Date.now()}`,
      { headers, cache: 'no-store' }
    );
    if (resp.status === 404) return { marks: {} };
    if (!resp.ok) return null;
    const info = await resp.json();
    const text = decodeURIComponent(escape(atob(String(info?.content || '').replace(/\s+/g, ''))));
    const parsed = JSON.parse(text || '{}');
    return { marks: parsed && typeof parsed.marks === 'object' && parsed.marks ? parsed.marks : {}, sha: info?.sha };
  } catch {
    return null;
  }
}
/** Adds marks to the documentary's file on GitHub (newest mark of each clip wins). False if it could not. */
async function pushViralPublishedMarksToGitHub(docId: string, newMarks: ViralPublishedMarks): Promise<boolean> {
  try {
    const token = getBrowserGitHubToken();
    if (!token) return false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await fetchViralPublishedMarksFromGitHub(docId);
      if (!current) return false;
      const merged: ViralPublishedMarks = { ...current.marks };
      for (const [clipId, m] of Object.entries(newMarks)) {
        if (!merged[clipId] || (Number(m.at) || 0) >= (Number(merged[clipId].at) || 0)) merged[clipId] = m;
      }
      const body = JSON.stringify({ docId, marks: merged }, null, 2);
      const resp = await fetch(
        `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${viralPublishedRepoPath(docId)}`,
        {
          method: 'PUT',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `token ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            message: 'Marcas de publicado de viral clips',
            content: btoa(unescape(encodeURIComponent(body))),
            branch: GITHUB_BRANCH,
            ...(current.sha ? { sha: current.sha } : {}),
          }),
        }
      );
      if (resp.ok) return true;
      // 409/422: someone else wrote in between — read again and retry once
      if (resp.status !== 409 && resp.status !== 422) return false;
    }
    return false;
  } catch {
    return false;
  }
}

// Closing line of the pinned comment on Facebook: it carries the link the description promises ("el enlace
// está en los comentarios") — the documentary's own link when it was pasted, otherwise the channel's
// Last text to copy, for every network: the call to tap the link
// The call to tap the link: one of these, picked at random every time a clip is opened (never the one shown last)
// Short ones only (12/17/2026: the long ones did not fit beside the link); same order as VIRAL_TAP_HERE_TEXTS_EN
const VIRAL_TAP_HERE_TEXTS = [
  '¡TOCA AQUÍ!',
  '¡DOCUMENTAL COMPLETO AQUÍ!',
  '¡VIDEO COMPLETO AQUÍ!',
  '¡MIRA EL DOCUMENTAL!',
  '¡HISTORIA COMPLETA AQUÍ!',
  '¡VER DOCUMENTAL COMPLETO!',
  '¡MIRA EL DOCUMENTAL COMPLETO!',
  '¡LA HISTORIA COMPLETA, AQUÍ!',
  '¡TOCA Y MIRA EL DOCUMENTAL!',
  '¡TOCA AQUÍ: DOCUMENTAL COMPLETO!',
  '¡LA HISTORIA COMPLETA ESTÁ AQUÍ!',
  '¡SIGUE LA HISTORIA AQUÍ!',
  '¡MÍRALO COMPLETO AQUÍ!',
  '¿CÓMO TERMINA? ¡TOCA AQUÍ!',
];
const VIRAL_TAP_HERE_LAST_KEY = 'huellas_viral_tap_here_last';
/** A text of the list at random, different from the one shown last on this device. */
function pickViralTapHereIndex(): number {
  let last = -1;
  try {
    last = Number(localStorage.getItem(VIRAL_TAP_HERE_LAST_KEY) ?? -1);
  } catch {}
  let next = Math.floor(Math.random() * VIRAL_TAP_HERE_TEXTS.length);
  if (next === last) next = (next + 1) % VIRAL_TAP_HERE_TEXTS.length;
  try {
    localStorage.setItem(VIRAL_TAP_HERE_LAST_KEY, String(next));
  } catch {}
  return next;
}
/** The pinned comment without any line about YouTube or the link (older lists carry "…(enlace en la bio)"). */
function viralCommentQuestionOnly(comment: string): string {
  const sentences = String(comment || '')
    .trim()
    .split(/(?<=[.!?…])\s+/)
    .filter((s) => s && !/youtube|enlace|\blink\b|\bbio\b|biograf[ií]a|documental completo|video completo|full documentary|full video/i.test(s));
  return sentences.join(' ').trim();
}

/** Single universal pinned comment across all networks: the debate question alone. */
function buildViralPinnedComment(comment: string): string {
  return viralCommentQuestionOnly(comment) || String(comment || '').trim();
}

/** Single universal description across all networks: clip text, universal closing CTA and hashtags. */
function buildViralDescription(caption: string, hashtags: string, lang: ViralLang = 'es'): string {
  return [String(caption || '').trim(), VIRAL_DESCRIPTION_CTA_UNIVERSAL_BY_LANG[lang] || VIRAL_DESCRIPTION_CTA_DEFAULT, limitHashtags(hashtags, VIRAL_HASHTAG_SAVED_MAX)]
    .filter(Boolean)
    .join('\n\n');
}

/** A new clip carries exactly 3 hashtags; clips saved before 12/18/2026 keep their 5 (src/utils/hashtags.ts). */
const VIRAL_HASHTAG_COUNT = HASHTAG_COUNT;
const VIRAL_HASHTAG_SAVED_MAX = SAVED_HASHTAG_MAX;

/** Where a clip list came from: Gemini Web, or the local engine (ids `viral-clip-…` come from the Mac's engine). */
function viralClipsOrigin(clips: ViralClipSuggestion[]): 'gemini' | 'local' | '' {
  if (clips.length === 0) return '';
  if (clips[0].origin) return clips[0].origin;
  return 'local';
}

interface InstagramConfigData {
  igUserId: string;
  accessToken?: string;
  hasToken?: boolean;
  maskedToken?: string;
  accountUsername?: string;
  webhookVerifyToken: string;
  publicServerBaseUrl?: string;
  autoDm: {
    enabled: boolean;
    keyword: string;
    matchAnyCommentAskingLink: boolean;
    destinationUrl: string;
    dmMessageTemplate: string;
    publicCommentReply: string;
    enablePublicCommentReply: boolean;
  };
  sentDmLogs: Array<{
    id: string;
    recipientUsername: string;
    triggerType: 'comment' | 'story_reply';
    triggerText: string;
    sentUrl: string;
    mediaId?: string;
    sentAt: string;
    status: 'sent' | 'error';
    errorMsg?: string;
  }>;
  publishedHistory: Array<{
    id: string;
    clipTitle: string;
    publishMode: 'reel' | 'story' | 'combo_reel_story';
    reelMediaId?: string;
    reelPermalink?: string;
    storyMediaId?: string;
    publishedAt: string;
  }>;
}

interface ViralClipsStudioProps {
  documentaries: DocumentaryProject[];
  activeDoc?: DocumentaryProject | null;
  onSelectDoc?: (docId: string) => void;
  /** Saves the "Ciudad, País" of a documentary's story (only the documentary open in the app) */
  onSaveStoryPlace?: (docId: string, place: string) => void;
  downloadFolderPath?: string;
  downloadFolderName?: string;
}

// A first guess of "Ciudad, País" from the documentary's Stage 1 location, until it is written by hand:
// "(Ruta …): Londres y Oxford, Inglaterra; …" → "Londres y Oxford, Inglaterra",
// "Sevilla y Cádiz (España); Veracruz (México)" → "Sevilla y Cádiz, España",
// "Tenochtitlan, Lago de Texcoco, Ciudad de México, México" → "Ciudad de México, México"
function guessStoryPlace(historicalLocation: string): string {
  let s = String(historicalLocation || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // A label before the places ("(Ruta Principal …): ", "Ubicación: ")
  s = s.replace(/^\([^)]*\)\s*:?\s*/, '').replace(/^[^,;:()]{0,40}:\s*/, '');
  s = s.split(/\s*[;|]\s*/)[0] || s;
  // An explanation after the places ("… Inglaterra. — Escenario histórico principal …")
  s = (s.split(/\s+[—–]\s+|\.\s/)[0] || s).replace(/[.\s]+$/, '');
  // "X (País)" → "X, País"; a longer note in brackets is dropped
  s = s.replace(/\s*\(([^),]{1,25})\)\s*$/, ', $1').replace(/\s*\([^)]*\)/g, '');
  const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
  return (parts.length > 2 ? parts.slice(-2) : parts).join(', ').slice(0, 80);
}

function formatMMSS(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

// Lines that never go inside a viral clip: the YouTube hook, the channel call, the slogan and the farewell
const VIRAL_FORBIDDEN_LINE_RES = [
  /^en los proximos minutos/,
  /si quieres seguir cruzando el umbral/,
  /dale like a este video/,
  /cada historia deja una huella/,
  /aqui seguimos sus rastros/,
  /dejanos saber en los comentarios/,
  // (an English documentary's)
  /^in the next few minutes/,
  /keep crossing the threshold of time/,
  /every story leaves a trace/,
  /we follow its trail/,
  /let us know in the comments/,
];
function isViralForbiddenLine(text: string): boolean {
  const t = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return VIRAL_FORBIDDEN_LINE_RES.some((re) => re.test(t));
}

// Gemini's seconds are not trusted: it rounds them or adds up to reach the length, and a clip then starts or
// ends in the middle of a sentence. Every piece is moved to whole sentences of the transcript (start = the
// nearest sentence start, end = the nearest sentence end) and the forbidden lines are taken out.
function snapViralPiecesToSentences(
  pieces: Array<{ startSec: number; endSec: number }>,
  sentences: Array<{ start: number; end: number; text: string }>,
  sceneCuts: number[] = []
): Array<{ startSec: number; endSec: number }> {
  if (sentences.length === 0 || pieces.length === 0) return pieces;
  const keep = new Set<number>();
  for (const p of pieces) {
    let i = 0;
    let j = 0;
    for (let k = 0; k < sentences.length; k++) {
      if (Math.abs(sentences[k].start - p.startSec) < Math.abs(sentences[i].start - p.startSec)) i = k;
      if (Math.abs(sentences[k].end - p.endSec) < Math.abs(sentences[j].end - p.endSec)) j = k;
    }
    for (let k = i; k <= Math.max(i, j); k++) if (!isViralForbiddenLine(sentences[k].text)) keep.add(k);
  }
  const idx = Array.from(keep).sort((a, b) => a - b);
  const out: Array<{ startSec: number; endSec: number }> = [];
  let runStart = -1;
  for (let n = 0; n < idx.length; n++) {
    if (runStart < 0) runStart = idx[n];
    if (n === idx.length - 1 || idx[n + 1] !== idx[n] + 1) {
      const first = sentences[runStart];
      const last = sentences[idx[n]];
      const prev = sentences[runStart - 1];
      const next = sentences[idx[n] + 1];
      // A little air: the voice is not clipped, and the line before or after is never touched
      let st = Math.max(0, prev ? Math.max(prev.end + 0.05, first.start - 0.15) : first.start - 0.15);
      let en = next ? Math.max(last.end, Math.min(last.end + 0.45, next.start - 0.1)) : last.end + 0.45;
      // A sliver of a scene (under a second, with no voice on it) at either edge is left out: the piece starts
      // right after that change of scene, or ends right before it
      for (const cut of sceneCuts) {
        if (cut > st && cut - st < 1 && cut <= first.start + 0.02) st = cut + 0.03;
        if (cut < en && en - cut < 1 && cut >= last.end - 0.02) en = cut - 0.03;
      }
      // A scene that shows for under a second WITH voice on it cannot be left out: the piece takes the air
      // around it so that scene lasts a full second (it flashed by for half a second before a cut), without
      // ever reaching the line before or after
      for (const cut of sceneCuts) {
        if (cut > st && cut < en && en - cut < 1 && cut < last.end - 0.02) {
          const maxEn = next ? next.start - 0.1 : cut + 1;
          if (maxEn > en) en = Math.min(cut + 1, maxEn);
        }
        if (cut > st && cut < en && cut - st < 1 && cut > first.start + 0.02) {
          const minSt = prev ? prev.end + 0.05 : 0;
          if (minSt < st) st = Math.max(cut - 1, minSt, 0);
        }
      }
      if (en > st) out.push({ startSec: Number(st.toFixed(2)), endSec: Number(en.toFixed(2)) });
      runStart = -1;
    }
  }
  return out.length > 0 ? out : pieces;
}

function buildWordsFromSegmentClient(
  text: string,
  startSec: number,
  endSec: number
): WordTimestamp[] {
  const tokens = String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [];
  const span = Math.max(0.2, endSec - startSec);
  const totalChars = tokens.reduce((acc, w) => acc + Math.max(2, w.length), 0);
  let cursor = startSec;
  return tokens.map((w, idx) => {
    const weight = Math.max(2, w.length) / totalChars;
    const dur = span * weight;
    const wStart = Number(cursor.toFixed(2));
    const wEnd =
      idx === tokens.length - 1 ? Number(endSec.toFixed(2)) : Number((cursor + dur).toFixed(2));
    cursor += dur;
    return { word: w, start: wStart, end: Math.max(wStart + 0.08, wEnd) };
  });
}

/**
 * A "copy" button that answers at once: the text goes to the clipboard and the button says "¡Copiado!" by
 * itself, without the whole studio being drawn again (that took a moment on a phone, and the button seemed
 * slow). `touch-action: manipulation` takes away the phone's wait for a second tap.
 */
const ViralCopyButton: React.FC<{
  getText: () => string;
  label: string;
  disabled?: boolean;
  /** 'link' = the small amber text buttons; 'box' = the framed button next to the YouTube link */
  look?: 'link' | 'box';
}> = ({ getText, label, disabled, look = 'link' }) => {
  const [copied, setCopied] = useState<boolean>(false);
  const timerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    []
  );
  const onClick = () => {
    try {
      void navigator.clipboard.writeText(getText());
    } catch {}
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1800);
  };
  if (look === 'box') {
    return (
      <button
        type="button"
        disabled={disabled}
        onClick={onClick}
        style={{ touchAction: 'manipulation' }}
        className="shrink-0 px-3 py-2 rounded-xl border border-sky-500/40 bg-sky-500/10 text-sky-200 text-xs font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
      >
        {copied ? '✅ Copiado' : label}
      </button>
    );
  }
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      style={{ touchAction: 'manipulation' }}
      className="text-[11px] text-amber-300 hover:text-amber-200 flex items-center gap-1 cursor-pointer disabled:opacity-40"
    >
      {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
      <span>{copied ? '¡Copiado!' : label}</span>
    </button>
  );
};

export const ViralClipsStudio: React.FC<ViralClipsStudioProps> = ({
  documentaries,
  activeDoc,
  onSelectDoc,
  onSaveStoryPlace,
  downloadFolderPath,
  downloadFolderName,
}) => {
  // 1. Source Selection ('doc' | 'text' | 'upload' | 'youtube')
  const [sourceMode, setSourceMode] = useState<'doc' | 'text' | 'upload' | 'youtube'>('doc');
  // Title + narration text recipe state (Raydel 12/30/2026 02:27 PM: Mariel, Alcatraz, Normandía — 100% new material, no folder import)
  const [textSources, setTextSources] = useState<Array<{ id: string; slug: string; title: string; storyText: string; lineCount?: number; updatedAt?: number }>>([]);
  const [textRecipeTitle, setTextRecipeTitle] = useState<string>('');
  const [textRecipeClipTitle, setTextRecipeClipTitle] = useState<string>('');
  const [textRecipeStory, setTextRecipeStory] = useState<string>('');
  const [textRecipeSourceId, setTextRecipeSourceId] = useState<string>('');
  const [textRecipePrompt, setTextRecipePrompt] = useState<string>('');
  const [textRecipeMeta, setTextRecipeMeta] = useState<{ lineCount: number; sourceId: string; clipId: string } | null>(null);
  const [textRecipeBusy, setTextRecipeBusy] = useState<boolean>(false);
  const [textRecipeErr, setTextRecipeErr] = useState<string>('');
  const textRecipeReqIdRef = useRef<number>(0);
  const textRecipeAbortRef = useRef<AbortController | null>(null);
  const invalidateTextRecipePrompt = () => {
    textRecipeReqIdRef.current += 1;
    try {
      textRecipeAbortRef.current?.abort();
    } catch {}
    textRecipeAbortRef.current = null;
    setTextRecipeBusy(false);
    setTextRecipePrompt('');
    setTextRecipeMeta(null);
    setTextRecipeErr('');
  };
  useEffect(() => {
    if (sourceMode !== 'text') return;
    let cancelled = false;
    fetch(viralApi('/api/viral-clips/text-sources'), { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d?.ok && Array.isArray(d.sources)) setTextSources(d.sources);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sourceMode]);
  // What is being typed in "Lugar de la historia" (null = showing the saved value or the guess)
  const [storyPlaceDraft, setStoryPlaceDraft] = useState<string | null>(null);
  const [storyPlaceDraftDocId, setStoryPlaceDraftDocId] = useState<string>('');
  const [selectedDocId, setSelectedDocId] = useState<string>(
    activeDoc?.id || documentaries[0]?.id || ''
  );

  // Source Media & Transcript state
  const [sourceTitle, setSourceTitle] = useState<string>('');
  const [sourceVideoUrl, setSourceVideoUrl] = useState<string>('');
  const [sourceLocalPath, setSourceLocalPath] = useState<string>('');
  const [docRootFolder, setDocRootFolder] = useState<string>('');
  const [sourceDurationSec, setSourceDurationSec] = useState<number>(180);
  const [transcriptSegments, setTranscriptSegments] = useState<TranscriptSegmentItem[]>([]);
  // The language of that narration (the documentary's own; 12/09/2026). A clip in the other language reads the
  // Etapa 11 track of that language (langTranscript) and its 9:16 stretch carries that voice.
  const [docLanguage, setDocLanguage] = useState<ViralLang>('es');
  const [langTranscript, setLangTranscript] = useState<{
    docId: string;
    lang: ViralLang;
    segments: TranscriptSegmentItem[];
    aligned: boolean;
    stale: boolean;
    missing: string;
    /** the voice exists but only in iCloud: nothing to create */
    inIcloud?: boolean;
    loading: boolean;
  } | null>(null);
  // The transcript loaded now has estimated times (the Mac did not answer, or the documentary has no final
  // video's subtitles): it must never replace words that were read from the real subtitles
  const [transcriptEstimated, setTranscriptEstimated] = useState<boolean>(false);
  const [isLoadingSource, setIsLoadingSource] = useState<boolean>(false);
  const [sourceStatusMsg, setSourceStatusMsg] = useState<string>('');
  // Video maestro 16:9 que está solo en iCloud (sin descargar en la Mac). Ya no hace falta bajarlo: solo servía de
  // imagen provisional mientras se prepara el tramo 9:16 del clip
  // The 9:16 picture of the clip on screen: its own stretch of the documentary, rendered on the Mac by the
  // editor's exporter (the editor's framing per scene, logo, no captions). The preview plays it and a saved clip
  // is cut from one like it; there is no whole-documentary 9:16 master any more.
  type ViralClipStretch = {
    /** idle: not made and not asked for (it is made with «Crear vista previa 9:16») */
    state: 'ready' | 'building' | 'no_recipe' | 'error' | 'idle';
    reasons: string[];
    building: boolean;
    /** The Mac's exporter is busy with something else: this stretch waits its turn */
    waiting?: boolean;
    /** ...and what that something is, in plain words (older servers do not send it) */
    waitingFor?: string;
    /** Files of the clip that are only in iCloud and are coming down to the Mac first */
    downloading?: number;
    /** A video export from the editor is running: the stretch is made beside it, slower (older servers do not send it) */
    besideExport?: boolean;
    progressPct: number;
    exists: boolean;
    fresh: boolean;
    lastError: string;
    path: string;
    url: string;
    /** Timeline ranges the file does NOT hold (everything before and between its scenes) */
    skipRanges916: Array<{ start: number; end: number }>;
    /** Timeline ranges the file holds, laid end to end */
    ranges?: Array<{ start: number; end: number }>;
    /** The iPhone's preview: only the clip's pieces, one right after the other (no jumps while it plays) */
    joined?: boolean;
    /** That joined file is made as the saved clip (one cut per scene, the music on): nothing is held on top */
    pictureRuns?: boolean;
    /** The joined file is being made; the stretch plays meanwhile */
    cutPending?: boolean;
    /** The stretch alone would show a 16:9 title card: nothing plays until the joined file is ready */
    titleCardWait?: boolean;
    builtAt: number;
    /** The clip pieces this answer was asked for */
    forKey?: string;
  };
  const [viralMaster, setViralMaster] = useState<ViralClipStretch | null>(null);
  // Documentary clips changed after the final 16:9 video was exported (viral clips are cut from that file)
  const [staleMasterClips, setStaleMasterClips] = useState<number[]>([]);
  const [masterExportedAt, setMasterExportedAt] = useState<number>(0);
  const [cloudOnlyMaster, setCloudOnlyMaster] = useState<{ path: string; sizeMB: number } | null>(null);
  const [isRequestingCloudMaster, setIsRequestingCloudMaster] = useState<boolean>(false);
  // After asking iCloud for the master video the source reloads by itself until the file is on the Mac
  const [cloudMasterRequested, setCloudMasterRequested] = useState<boolean>(false);
  const [isWaitingGeminiClips, setIsWaitingGeminiClips] = useState<boolean>(false);

  // YouTube input
  const [youtubeUrlInput, setYoutubeUrlInput] = useState<string>('');

  // 2. OpusClip Virality Engine Settings
  // 62–90 s by default: TikTok only pays for videos longer than one minute
  const [targetDurationRange, setTargetDurationRange] = useState<'15_30' | '30_60' | '60_90'>(
    '60_90'
  );
  // 0 = Auto: the analysis decides how many clips the video supports
  const [desiredClipCount, setDesiredClipCount] = useState<number>(0);
  // Hook teaser removed: clips are pieces of the documentary in order (cuts allowed)
  const structurePreference = 'continuous' as const;
  const [customTopicFilter, setCustomTopicFilter] = useState<string>('');
  const [isAnalyzingViral, setIsAnalyzingViral] = useState<boolean>(false);

  // 3. Generated Viral Clips & Active Selection
  const [viralClips, setViralClips] = useState<ViralClipSuggestion[]>([]);
  const [selectedClipId, setSelectedClipId] = useState<string>('');
  const selectedClipSeenRef = useRef<string>('');
  const selectedClipAtRef = useRef<number>(0);
  const clipListBoxRef = useRef<HTMLDivElement | null>(null);

  // 4. Global Caption & Overlay Customization
  // Viral Clips: como máximo 2 palabras por línea de caption
  const [wordsPerLine, setWordsPerLine] = useState<number>(3);
  const [fontSizeScaleOwn, setFontSizeScale] = useState<number>(1.3); // XL Viral by default
  // Seconds of the editor's timeline where the picture changes scene (documentaries only)
  const [sceneCuts, setSceneCuts] = useState<number[]>([]);
  const [captionYPercent, setCaptionYPercent] = useState<number>(75);
  // The documentary's 9:16 look (logo + captions), mirrored by the preview and used by the render
  const [look916, setLook916] = useState<{
    logoWPct: number;
    logoXPct: number;
    logoYPct: number;
    /** Top of the on-screen title text (below the logo), % of the frame height */
    hookBannerTopPct?: number;
    logoOpacity: number;
    captionBottomPct: number;
    captionEmOfHeight: number;
  } | null>(null);
  const [officialLogoDataUrl, setOfficialLogoDataUrl] = useState<string>('');
  const previewFrameRef = useRef<HTMLDivElement | null>(null);
  const [previewFrameH, setPreviewFrameH] = useState<number>(551);
  const [showHookBanner, setShowHookBanner] = useState<boolean>(true);
  // Title look: 'poster_gold' = condensed poster letters (bone white + gold, worn), big for 8 s and then
  // small until the end; 'yellow_box' = the earlier yellow banner (first 8 s only)
  const [titleStyle, setTitleStyle] = useState<'poster_gold' | 'yellow_box'>(() => {
    try {
      return localStorage.getItem('huellas_viral_title_style') === 'yellow_box' ? 'yellow_box' : 'poster_gold';
    } catch {
      return 'poster_gold';
    }
  });
  const [tapHereIdx, setTapHereIdx] = useState<number>(() => pickViralTapHereIndex());
  useEffect(() => {
    try {
      // The choice used to be remembered here
      localStorage.removeItem('huellas_viral_link_place');
    } catch {}
  }, []);
  const [docYoutubeUrl, setDocYoutubeUrl] = useState<string>('');
  // The documentary's own design for its clips' title and captions (null = the classic look). Gemini chooses
  // it from the documentary's era, place and story when the clips are asked for; every piece can be changed
  // by hand. `docStyleLocked`: Gemini never changes it (asking for clips again keeps the design).
  const [docStyle, setDocStyle] = useState<ViralDocStyle | null>(null);
  const [docStyleLocked, setDocStyleLocked] = useState<boolean>(false);
  // Speed of all the documentary's clips, picture and voice (normalizeViralClipSpeed): for a narrator that
  // speaks slowly. Saved on the Mac for the documentary; the player plays at it and the export is made at it.
  const [docClipSpeed, setDocClipSpeed] = useState<number>(1);
  const clipSpeed = sourceMode === 'doc' ? docClipSpeed : 1;
  // One design per documentary: with a graphics design, the title takes its letters and colours
  const sharedDocDesign = useMemo(
    () => (sourceMode === 'doc' ? docGraphicsDesignOf(documentaries.find((d) => d.id === selectedDocId) || null) : null),
    [sourceMode, documentaries, selectedDocId]
  );
  const titleFollowsDocDesign = viralTitleFollowsDocDesign(sharedDocDesign, docStyleLocked);
  // The captions' size is the design's (Etapa 12, Viral Clips part); the selector here only without a design
  const fontSizeScale = sharedDocDesign ? sharedDocDesign.formats.clips.captionScale : fontSizeScaleOwn;
  // What is drawn: the documentary's design, or plain white letters while it has none
  const lookStyle: ViralDocStyle = viralStyleWithDocDesign(docStyle || VIRAL_PLAIN_STYLE, sharedDocDesign, docStyleLocked);
  const docStyleLockedRef = useRef<boolean>(false);
  docStyleLockedRef.current = docStyleLocked;
  // Designs of the other documentaries: a whole combination is never repeated
  const [otherDocStyles, setOtherDocStyles] = useState<Array<{ docId: string; title: string; style: ViralDocStyle }>>([]);
  const otherDocStylesRef = useRef(otherDocStyles);
  otherDocStylesRef.current = otherDocStyles;
  const [showDesignEditor, setShowDesignEditor] = useState<boolean>(false);
  // Cover: the clip's last frame is a still of the clip with the big title
  const [showCover, setShowCover] = useState<boolean>(() => {
    try {
      return localStorage.getItem('huellas_viral_cover') !== 'off';
    } catch {
      return true;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('huellas_viral_cover', showCover ? 'on' : 'off');
    } catch {}
  }, [showCover]);
  const [coverCandidates, setCoverCandidates] = useState<{ candidates: ViralCoverCandidate[]; bestClipSec: number | null }>({
    candidates: [],
    bestClipSec: null,
  });
  const [coverLoading, setCoverLoading] = useState<boolean>(false);
  // Description and comment are shown as they will be copied; their editable parts open on demand
  const [editViralTexts, setEditViralTexts] = useState<boolean>(false);
  // "VIDEO COMPLETO EN YOUTUBE" for the last 5 s of the clip
  const [showYoutubeNotice, setShowYoutubeNotice] = useState<boolean>(() => {
    try {
      return localStorage.getItem('huellas_viral_youtube_notice') !== 'off';
    } catch {
      return true;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('huellas_viral_title_style', titleStyle);
      localStorage.setItem('huellas_viral_youtube_notice', showYoutubeNotice ? 'on' : 'off');
    } catch {}
  }, [titleStyle, showYoutubeNotice]);

  // 5. Video Preview Player State
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [origPlayerState, setOrigPlayerState] = useState<{ key: string; useFull: boolean; failed: boolean; retry: number }>({
    key: '',
    useFull: false,
    failed: false,
    retry: 0,
  });
  const [playheadSec, setPlayheadSec] = useState<number>(0);
  const [actionToast, setActionToast] = useState<string>('');

  // 6. Instagram settings kept only for the analyze request (no Instagram UI: clips are published by hand)
  const [igConfig, setIgConfig] = useState<InstagramConfigData>({
    igUserId: '',
    accessToken: '',
    hasToken: false,
    maskedToken: '',
    accountUsername: '',
    webhookVerifyToken: 'huellas_ig_verify_2026',
    publicServerBaseUrl: '',
    autoDm: {
      enabled: true,
      keyword: 'HUELLAS',
      matchAnyCommentAskingLink: true,
      destinationUrl: 'https://www.youtube.com/@HuellasdelaHumanidad',
      dmMessageTemplate:
        '¡Hola @{{username}}! 🙌 Aquí tienes el link directo para ver el documental completo en alta definición:\n\n🔗 {{url}}\n\n¡Gracias por ver Huellas de la Humanidad!',
      publicCommentReply:
        '¡Te acabo de enviar el link directo al documental completo por mensaje privado (DM)! 📩✨',
      enablePublicCommentReply: true,
    },
    sentDmLogs: [],
    publishedHistory: [],
  });

  useEffect(() => {
    setTapHereIdx(pickViralTapHereIndex());
  }, [selectedClipId, selectedDocId]);
  const tapHereText = VIRAL_TAP_HERE_TEXTS[tapHereIdx] || VIRAL_TAP_HERE_TEXTS[0];
  const selectedClip = useMemo(
    () => viralClips.find((c) => c.id === selectedClipId) || viralClips[0] || null,
    [viralClips, selectedClipId]
  );

  // A clip in the documentary's other language reads that language's Etapa 11 track from the Mac (its sentences
  // and words on the documentary's clock). Asked again now and then while its words are still being placed or
  // while Etapa 11 is still making it.
  const [langTranscriptTick, setLangTranscriptTick] = useState(0);
  const wantedLang: ViralLang | '' =
    sourceMode === 'doc' && selectedDocId && selectedClip && viralLangOf(selectedClip.lang) !== docLanguage
      ? viralLangOf(selectedClip.lang)
      : '';
  useEffect(() => {
    if (!wantedLang || !selectedDocId) return;
    const docId = selectedDocId;
    const lang = wantedLang;
    let cancelled = false;
    let timer: number | null = null;
    setLangTranscript((prev) =>
      prev && prev.docId === docId && prev.lang === lang ? { ...prev, loading: true } : { docId, lang, segments: [], aligned: false, stale: false, missing: '', loading: true }
    );
    const ask = async () => {
      let again = 0;
      try {
        const r = await fetch(viralApi(`/api/viral-clips/lang-transcript?docId=${encodeURIComponent(docId)}&lang=${lang}`), { cache: 'no-store' });
        const data = r.ok ? await r.json() : null;
        if (cancelled) return;
        if (data?.ok) {
          const segments: TranscriptSegmentItem[] = Array.isArray(data.segments) ? data.segments : [];
          setLangTranscript((prev) => {
            const same =
              prev &&
              prev.docId === docId &&
              prev.lang === lang &&
              prev.aligned === Boolean(data.aligned) &&
              prev.missing === String(data.missing || '') &&
              prev.segments.length === segments.length &&
              !prev.loading;
            return same
              ? prev
              : {
                  docId,
                  lang,
                  segments,
                  aligned: Boolean(data.aligned),
                  stale: Boolean(data.stale),
                  missing: String(data.missing || ''),
                  // (a server from before this field says it only in its message)
                  inIcloud: Boolean(data.inIcloud) || /no hace falta crearla/i.test(String(data.missing || '')),
                  loading: false,
                };
          });
          // Words still being placed, or the track still being made: look again later
          if (data.missing) again = 45000;
          else if (!data.aligned) again = 30000;
        } else {
          again = 30000;
        }
      } catch {
        again = 30000;
      }
      if (!cancelled && again) timer = window.setTimeout(ask, again);
    };
    void ask();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [wantedLang, selectedDocId, langTranscriptTick]);

  // Each clip's caption words always come from the transcript loaded now (the final video's Subtitulos.srt),
  // never from the copy saved with the clip: lists saved from an older, estimated script had words ~2 s off
  // and missing the first phrase. Also follows start/end edits.
  useEffect(() => {
    if (isLoadingSource || transcriptSegments.length === 0 || viralClips.length === 0) return;
    const sig = (ws: WordTimestamp[] = []) => ws.map((w) => `${w.word}@${Number(w.start).toFixed(2)}`).join(' ');
    let changed = false;
    const wordsSource: 'real' | 'estimated' = transcriptEstimated ? 'estimated' : 'real';
    const next = viralClips.map((c) => {
      // A clip in the documentary's other language: the words of that language's track, over its moved pieces
      // (left as they are while that track is not loaded)
      if (viralLangOf(c.lang) !== docLanguage) {
        const lt = langTranscript;
        if (!lt || lt.docId !== selectedDocId || lt.lang !== viralLangOf(c.lang) || lt.segments.length === 0) return c;
        const moved = adaptViralClipTimesToLang(c, lt.segments);
        const ws: WordTimestamp[] = [];
        for (const seg of lt.segments) {
          if (!(seg.end > moved.startSec && seg.start < moved.endSec)) continue;
          for (const w of seg.words || buildWordsFromSegmentClient(seg.text, seg.start, seg.end)) {
            if (w.end > moved.startSec && w.start < moved.endSec) ws.push(w);
          }
        }
        if (ws.length === 0) return c;
        const src: 'real' | 'estimated' = lt.aligned ? 'real' : 'estimated';
        if (sig(ws) === sig(c.words) && c.wordsSource === src) return c;
        changed = true;
        return { ...c, words: ws, wordsSource: src, transcriptExcerpt: ws.map((w) => w.word).join(' ') };
      }
      // Real words are kept while only an estimate is at hand (a clip saved with estimated words had its
      // captions up to a second ahead of the voice)
      if (transcriptEstimated && c.wordsSource === 'real' && (c.words || []).length > 0) return c;
      const st = Number(c.startSec) || 0;
      const en = Number(c.endSec) || st;
      const words: WordTimestamp[] = [];
      for (const seg of transcriptSegments) {
        if (!(seg.end > st && seg.start < en)) continue;
        const wList = seg.words || buildWordsFromSegmentClient(seg.text, seg.start, seg.end);
        for (const w of wList) if (w.end > st && w.start < en) words.push(w);
      }
      if (words.length === 0) return c;
      if (sig(words) === sig(c.words)) {
        if (c.wordsSource === wordsSource) return c;
        changed = true;
        return { ...c, wordsSource };
      }
      changed = true;
      return { ...c, words, wordsSource, transcriptExcerpt: words.map((w) => w.word).join(' ') };
    });
    if (changed) setViralClips(next);
  }, [transcriptSegments, viralClips, isLoadingSource, transcriptEstimated, langTranscript, docLanguage, selectedDocId]);

  // Goes up each time the Mac answers again after not answering (it was off, or its address changed): what is
  // read from it only once is then read again
  const [macBackTick, setMacBackTick] = useState<number>(0);
  // Documentary whose video, voice times and scene cuts were really read from the Mac ('' = estimated ones)
  const docSourceFromMacRef = useRef<string>('');
  // The Mac did not answer when the documentary's video and voice times were asked for
  const [docSourceMissing, setDocSourceMissing] = useState<boolean>(false);
  // The Mac's address the player's video was last built with: when a new one is found, the video follows it
  // (never emptied, so a short network cut does not reload a video that is playing)
  const [macAddressTick, setMacAddressTick] = useState<string>('');
  useEffect(
    () =>
      subscribeMediaBridge((snap) => {
        if (snap.activeOrigin) setMacAddressTick(snap.activeOrigin);
      }),
    []
  );

  // Load Instagram config on mount (and again when the Mac is back)
  useEffect(() => {
    fetch(viralApi('/api/viral-clips/instagram-config'))
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.ok && data.config) {
          setIgConfig(data.config);
        }
      })
      .catch(() => {});
  }, [macBackTick]);

  // Sync selectedDocId when activeDoc changes
  useEffect(() => {
    if (activeDoc?.id && !selectedDocId) {
      setSelectedDocId(activeDoc.id);
    }
  }, [activeDoc?.id, selectedDocId]);

  // Load Documentary Source when sourceMode === 'doc' and selectedDocId changes
  // The narration on screen belongs to this documentary. An answer for a documentary chosen earlier can arrive
  // after the one chosen now (it is bigger, or its video takes longer to read): it is dropped, so the narration
  // of one documentary never stays on screen under another (Gemini was once sent Video 31's under Video 74).
  const docSourceLoadSeqRef = useRef(0);
  const transcriptDocIdRef = useRef('');
  const handleLoadDocumentarySource = async (docIdToLoad: string) => {
    if (!docIdToLoad) return;
    const loadSeq = ++docSourceLoadSeqRef.current;
    const stale = () => loadSeq !== docSourceLoadSeqRef.current;
    if (transcriptDocIdRef.current !== docIdToLoad) {
      // Another documentary's narration is not shown while this one's is on its way
      transcriptDocIdRef.current = '';
      setTranscriptSegments([]);
    }
    // The documentary's own language (12/09/2026: its narration is the clips' base in either language; a clip in
    // the other language takes Etapa 11's track of it)
    setDocLanguage(isDocEnglish(documentaries.find((d) => d.id === docIdToLoad)) ? 'en' : 'es');
    setIsLoadingSource(true);
    setSourceStatusMsg('Cargando video master y transcripción del documental...');
    setSceneCuts([]);
    // The Mac answered, even if with an error: asking again by itself would change nothing
    let macAnswered = false;
    try {
      const resp = await fetch(viralApi('/api/viral-clips/resolve-doc-source'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId: docIdToLoad,
          downloadFolderPath,
          downloadFolderName,
        }),
      });
      if (stale()) return;
      if (resp.ok) {
        const data = await resp.json();
        if (stale()) return;
        // The Mac says which documentary it answered for: never another one's narration
        if (data.ok && data.docId && String(data.docId) !== docIdToLoad) {
          setSourceStatusMsg('⚠️ La Mac respondió con otro documental. Vuelve a elegir este en el selector.');
          setIsLoadingSource(false);
          return;
        }
        if (data.ok) {
          if (data.docLanguage === 'en' || data.docLanguage === 'es') setDocLanguage(data.docLanguage);
          docSourceFromMacRef.current = docIdToLoad;
          transcriptDocIdRef.current = docIdToLoad;
          setDocSourceMissing(false);
          setSourceTitle(data.title || 'Documental');
          // Only the 16:9 final serves as the provisional picture while the clip's own 9:16 is prepared. The 9:16
          // Reel export does not: it carries its own captions and title, and without the intro its seconds
          // are not the timeline's (the clip showed double texts, at the wrong place).
          setSourceVideoUrl(data.masterVideoUrl || '');
          setSourceLocalPath(data.masterVideoPath || data.masterVideo9x16Path || '');
          setDocRootFolder(data.rootFolder || '');
          setSourceDurationSec(Number(data.durationSec) || 180);
          // Real word times: the final video's subtitles, or the voice's alignment on the editor's timeline
          setTranscriptEstimated(
            !/^(srt_video_final|voice_timeline_aligned|pista_espanola_alineada)/.test(String(data.transcriptSource || ''))
          );
          setTranscriptSegments(
            Array.isArray(data.transcriptSegments) ? data.transcriptSegments : []
          );
          setSceneCuts(Array.isArray(data.sceneCuts) ? data.sceneCuts.map(Number).filter(Number.isFinite) : []);
          setStaleMasterClips(
            Array.isArray(data.clipsNewerThanMaster) ? data.clipsNewerThanMaster.map(Number) : []
          );
          setViralMaster(null);
          setMasterExportedAt(Number(data.masterExportedAt) || 0);
          setCloudOnlyMaster(
            data.masterVideoCloudOnly && data.masterVideoPath
              ? { path: String(data.masterVideoPath), sizeMB: Number(data.masterVideoSizeMB) || 0 }
              : null
          );
          setSourceStatusMsg(
            data.masterVideoCloudOnly
              ? `☁️ El video 16:9 exportado está solo en iCloud (no descargado en la Mac) • ${
                  (data.transcriptSegments || []).length
                } segmentos de voz listos. No hace falta descargarlo: los clips salen directo del editor.`
              : data.masterVideoPath
              ? `✅ Video Master detectado (${formatMMSS(data.durationSec)}) • ${
                  (data.transcriptSegments || []).length
                } segmentos de voz listos.`
              : `📝 Guion cargado (${
                  (data.transcriptSegments || []).length
                } segmentos). No hace falta exportar el video: los clips salen directo del editor.`
          );
          if (data.transcriptSrtUnreadable) {
            setSourceStatusMsg(
              '⚠️ Los subtítulos del video final están solo en iCloud y la Mac no pudo leerlos: los tiempos de ahora son estimados. Vuelve a elegir este documental en un momento antes de pedir clips a Gemini.'
            );
          }
          setIsLoadingSource(false);
          return;
        }
        macAnswered = true;
      } else {
        const errData = await resp.json().catch(() => null);
        if (errData && errData.ok === false) macAnswered = true;
      }
    } catch {}
    if (stale()) return;

    // Client-side fallback if backend is offline
    if (docSourceFromMacRef.current === docIdToLoad) docSourceFromMacRef.current = '';
    setDocSourceMissing(!macAnswered);
    setCloudOnlyMaster(null);
    setStaleMasterClips([]);
    setViralMaster(null);
    const doc = documentaries.find((d) => d.id === docIdToLoad);
    if (doc) {
      setSourceTitle(doc.title);
      const segs: TranscriptSegmentItem[] = [];
      if (Array.isArray(doc.timelineSentences) && doc.timelineSentences.length > 0) {
        for (const s of doc.timelineSentences) {
          const t = String(s.text || '')
            .replace(/\[PAUSA[^\]]*\]/gi, '')
            .trim();
          if (t) {
            segs.push({
              start: s.start,
              end: s.end,
              text: t,
              words: buildWordsFromSegmentClient(t, s.start, s.end),
            });
          }
        }
      } else if (Array.isArray(doc.clips)) {
        for (const c of doc.clips) {
          const m = String(c.timeRange || '').match(/(\d+):(\d+)\s*-\s*(\d+):(\d+)/);
          const st = m
            ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10)
            : (Math.max(1, c.clipNumber) - 1) * 10;
          const en = m ? parseInt(m[3], 10) * 60 + parseInt(m[4], 10) : st + 10;
          const t = String(c.narrationSegment || '')
            .replace(/\[PAUSA[^\]]*\]/gi, '')
            .trim();
          if (t && !/^sin\s+voz/i.test(t)) {
            segs.push({
              start: st,
              end: en,
              text: t,
              words: buildWordsFromSegmentClient(t, st, en),
            });
          }
        }
      }
      setTranscriptEstimated(true);
      transcriptDocIdRef.current = docIdToLoad;
      setTranscriptSegments(segs);
      setSourceDurationSec(doc.targetDurationSeconds || 180);
      setSourceStatusMsg(
        `⚠️ La Mac no respondió: guion cargado con tiempos estimados (${segs.length} segmentos). Los tiempos reales y el video se cargan solos cuando la Mac responda.`
      );
    }
    setIsLoadingSource(false);
  };

  useEffect(() => {
    if (sourceMode !== 'doc') setCloudOnlyMaster(null);
    setCloudMasterRequested(false);
    if (sourceMode === 'doc' && selectedDocId) {
      handleLoadDocumentarySource(selectedDocId);
    }
  }, [sourceMode, selectedDocId]);

  // Automatic reload (no button): while iCloud downloads the requested master, check again every 20 s
  const loadDocSourceRef = useRef(handleLoadDocumentarySource);
  loadDocSourceRef.current = handleLoadDocumentarySource;
  // The Mac did not answer for this documentary's video and voice times: they are asked again by themselves
  // as soon as it answers (a light question every 15 s; nothing on screen changes until it does)
  useEffect(() => {
    if (!docSourceMissing || sourceMode !== 'doc' || !selectedDocId) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const ctrl = new AbortController();
        const stop = window.setTimeout(() => ctrl.abort(), 6000);
        const r = await fetch(viralApi(`/api/flow-pc/ping?t=${Date.now()}`), { cache: 'no-store', signal: ctrl.signal });
        window.clearTimeout(stop);
        const d = r.ok ? await r.json().catch(() => null) : null;
        if (!cancelled && d?.ok && docSourceFromMacRef.current !== selectedDocId) {
          void loadDocSourceRef.current(selectedDocId);
        }
      } catch {}
    }, 15000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [docSourceMissing, sourceMode, selectedDocId]);
  useEffect(() => {
    if (!cloudMasterRequested || !cloudOnlyMaster || sourceMode !== 'doc' || !selectedDocId) {
      if (cloudMasterRequested && !cloudOnlyMaster) setCloudMasterRequested(false);
      return;
    }
    const timer = window.setInterval(() => {
      void loadDocSourceRef.current(selectedDocId);
    }, 20000);
    return () => window.clearInterval(timer);
  }, [cloudMasterRequested, cloudOnlyMaster, sourceMode, selectedDocId]);

  // Detected clips are kept per documentary on the Mac: they come back after a reload or a restart.
  // `viralClipsDocIdRef` is the documentary the list on screen belongs to (never saved under another one).
  const viralClipsDocIdRef = useRef<string>('');
  // The documentary the list on screen belongs to, also when it is the copy from GitHub (Mac off)
  const viralShownDocIdRef = useRef<string>('');
  const viralSaveTimerRef = useRef<number | null>(null);
  // Documentaries whose viral clips are all published: a label in the selector (here and in the page's header)
  const viralDoneDocIds = useViralFullyPublishedDocIds(documentaries.map((d) => d.id));
  // The documentary whose clip was marked as published last goes first in the selector
  const docsByLastPublished = useDocsByLastViralPublished(documentaries);
  // Only documentaries already exported (an .mp4 in 06_Video_Final) are listed (12/17/2026); null: the Mac did not
  // answer (GitHub Pages with the Mac off), and then the whole list is shown
  const [exportedDocIds, setExportedDocIds] = useState<Set<string> | null>(null);
  const [exportedDocsTick, setExportedDocsTick] = useState<number>(0);
  useEffect(() => {
    let alive = true;
    fetch(viralApi('/api/viral-clips/exported-docs'), { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (alive && data?.ok && Array.isArray(data.ids)) setExportedDocIds(new Set<string>(data.ids.map(String)));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [macBackTick, exportedDocsTick, documentaries.length]);
  // Viral Clips, Tráileres, Format Explorer, POV Contemplativo o Cola de Videos (12/30/2026)
  // Cola de Videos is ONLY shown on the local app or private phone tunnel — NEVER on public domains (Skeptic #6)!
  const canShowColaVideosTab = (() => {
    if (typeof window === 'undefined') return false;
    const h = window.location.hostname.toLowerCase();
    return (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '::1' ||
      h.endsWith('.local') ||
      h.endsWith('.trycloudflare.com') ||
      /^192\.168\.\d+\.\d+$/.test(h) ||
      /^10\.\d+\.\d+\.\d+$/.test(h) ||
      /^172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(h)
    );
  })();
  const [viralSection, setViralSection] = useState<'clips' | 'trailers' | 'explorer' | 'pov_contemplative' | 'cola'>(
    () => (canShowColaVideosTab ? 'cola' : 'clips')
  );
  const [explorerMounted, setExplorerMounted] = useState(false);
  const [povContemplativeMounted, setPovContemplativeMounted] = useState(false);
  const [colaMounted, setColaMounted] = useState(() => canShowColaVideosTab);
  useEffect(() => {
    if (viralSection === 'explorer') setExplorerMounted(true);
    if (viralSection === 'pov_contemplative') setPovContemplativeMounted(true);
    if (viralSection === 'cola') setColaMounted(true);
  }, [viralSection]);
  // A documentary that is not exported yet has no viral clips, but its trailers can be made (12/18/2026, the user's
  // choice): the trailers section lists every documentary, in the list's usual order (12/19/2026: the newest one still
  // unpublished first, the finished ones at the bottom; it had put the not exported ones after every other one)
  const isDocExported = (docId: string) => !exportedDocIds || exportedDocIds.size === 0 || exportedDocIds.has(docId);
  const docsForSelector = useMemo(
    () =>
      exportedDocIds && exportedDocIds.size > 0
        ? viralSection === 'trailers'
          ? docsByLastPublished
          : docsByLastPublished.filter((d) => exportedDocIds.has(d.id))
        : docsByLastPublished,
    [docsByLastPublished, exportedDocIds, viralSection]
  );
  // A documentary not exported yet (the page's active one, say) is not shown among the clips: the first one listed is
  // (only on this page: the page's active documentary is not changed)
  useEffect(() => {
    if (viralSection !== 'clips') return;
    if (docsForSelector.length > 0 && selectedDocId && !docsForSelector.some((d) => d.id === selectedDocId)) {
      setSelectedDocId(docsForSelector[0].id);
    }
  }, [docsForSelector, selectedDocId, viralSection]);
  useEffect(() => {
    const docId = viralShownDocIdRef.current;
    if (sourceMode !== 'doc' || !docId || docId !== selectedDocId) return;
    reportViralPublishedCount(docId, viralClips.length, viralClips.filter((c) => c.published).length, viralLastPublishedAt(viralClips));
  }, [viralClips, selectedDocId, sourceMode]);
  // The Mac cannot be reached: the list on screen is the copy of the texts kept on GitHub (read and copy
  // only; "published" marks wait on this device until the Mac is back)
  const [viralOffline, setViralOffline] = useState<boolean>(false);
  // "Scenes in step with the voice" of this documentary's viral clips (kept on the Mac; null: not known)
  const [sceneSync, setSceneSync] = useState<{
    docId: string;
    on: boolean;
    applied: boolean;
    scenes: number;
    matched: number;
    maxShiftSec: number;
    note: string;
    hasTimeline: boolean;
  } | null>(null);
  const [sceneSyncBusy, setSceneSyncBusy] = useState(false);
  const readSceneSync = (docId: string, data: any) =>
    data?.ok
      ? {
          docId,
          on: Boolean(data.on),
          applied: Boolean(data.report?.applied),
          scenes: Number(data.report?.scenes) || 0,
          matched: Number(data.report?.matched) || 0,
          maxShiftSec: Number(data.report?.maxShiftSec) || 0,
          note: String(data.report?.note || ''),
          hasTimeline: Boolean(data.hasTimeline),
        }
      : null;
  useEffect(() => {
    setSceneSync(null);
    if (sourceMode !== 'doc' || !selectedDocId) return;
    let cancelled = false;
    const docId = selectedDocId;
    void fetch(viralApi(`/api/viral-clips/scene-sync?docId=${encodeURIComponent(docId)}`), { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled) setSceneSync(readSceneSync(docId, data));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sourceMode, selectedDocId]);
  const changeSceneSync = async (on: boolean) => {
    if (!selectedDocId || sceneSyncBusy) return;
    const docId = selectedDocId;
    setSceneSyncBusy(true);
    try {
      const resp = await fetch(viralApi('/api/viral-clips/scene-sync'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, on }),
      });
      const data = resp.ok ? await resp.json() : null;
      const next = readSceneSync(docId, data);
      if (!next) throw new Error('sin respuesta');
      setSceneSync(next);
      setActionToast(
        next.on
          ? next.applied
            ? `🎬 Escenas al ritmo de la voz: activado (${next.matched} de ${next.scenes} escenas). El 9:16 de cada clip se prepara de nuevo.`
            : `⚠️ ${next.note || 'No se pudo ajustar las escenas a la voz.'}`
          : '🎬 Escenas al ritmo de la voz: desactivado. Las escenas vuelven a ir como en el editor.'
      );
      // Where the picture changes scene moved: the documentary is read again
      void loadDocSourceRef.current(docId);
    } catch {
      setActionToast('⚠️ No se pudo cambiar el ajuste: la Mac no responde.');
    } finally {
      setSceneSyncBusy(false);
    }
  };
  // "Published" marks of the two trailers kept on GitHub (made from any device while the Mac was off)
  const [trailerRemoteMarks, setTrailerRemoteMarks] = useState<{ docId: string; marks: Partial<Record<TrailerSlot, TrailerPublishedMark>> } | null>(null);
  // The documentary's two trailers: the one shown in the panel, and each finished one (its own row in the clip list)
  const [trailerSlot, setTrailerSlot] = useState<TrailerSlot>(1);
  const trailersView = sourceMode === 'doc' && viralSection === 'trailers';
  const applyViralView = (view: ViralView) => {
    // A documentary not exported yet only has its trailers
    const v: ViralView = view === 'clips' && selectedDocId && !isDocExported(selectedDocId) ? 'trailer-1' : view;
    setViralSection(v === 'clips' ? 'clips' : 'trailers');
    if (v !== 'clips') setTrailerSlot((Number(v.slice(-1)) || 1) as TrailerSlot);
  };
  /** The user moves to a section (or to one of the trailers): remembered here and on the Mac for this documentary */
  const chooseViralView = (view: ViralView) => {
    applyViralView(view);
    const docId = selectedDocId;
    if (!docId) return;
    const at = Date.now();
    writeViralLastView(docId, view, at);
    fetch(viralApi('/api/viral-clips/last-view'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ docId, view, at }),
    }).catch(() => {});
  };
  /** The documentary whose trailer 2 has a script, also when it is not mounted yet */
  const [trailer2ScriptDoc, setTrailer2ScriptDoc] = useState('');
  const [trailerSummaries, setTrailerSummaries] = useState<Partial<Record<TrailerSlot, TrailerSummary | null>>>({});
  const trailerSummaryRows = TRAILER_SLOTS.map((slot) => trailerSummaries[slot]).filter(
    (t): t is TrailerSummary => Boolean(t && t.docId === selectedDocId)
  );
  // The section chosen last on any device (the Mac keeps it); this device's own choice wins when it is newer, and is
  // then taken to the Mac
  useEffect(() => {
    if (sourceMode !== 'doc' || !selectedDocId) return;
    const docId = selectedDocId;
    let cancelled = false;
    fetch(viralApi(`/api/viral-clips/last-view?docId=${encodeURIComponent(docId)}`), { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d?.ok) return;
        const local = readViralLastView(docId);
        const macAt = Number(d.at) || 0;
        if (local && local.at > macAt) {
          fetch(viralApi('/api/viral-clips/last-view'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ docId, view: local.view, at: local.at }),
          }).catch(() => {});
          return;
        }
        if (!isViralView(d.view) || (local && local.at === macAt)) return;
        writeViralLastView(docId, d.view, macAt);
        applyViralView(d.view);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceMode, selectedDocId, macBackTick]);
  // Their "published" marks count for the order of the documentary list, as a clip's does
  useEffect(() => {
    for (const t of TRAILER_SLOTS.map((slot) => trailerSummaries[slot])) {
      if (t) reportViralTrailerPublished(t.docId, t.published ? t.publishedAt : 0, t.slot);
    }
  }, [trailerSummaries]);
  useEffect(() => {
    // The section left last in this documentary: this device's at once, then the Mac's if it is newer (below)
    applyViralView(readViralLastView(selectedDocId)?.view || 'clips');
    if (!selectedDocId) return;
    let cancelled = false;
    const docId = selectedDocId;
    // A mark made here that the Mac never got is sent again
    for (const slot of TRAILER_SLOTS) {
      const markId = viralTrailerMarkId(slot);
      const waiting = readViralPublishedQueue()[docId]?.[markId];
      if (waiting) {
        void sendViralPublishedMarkToMac(docId, markId, waiting).then((ok) => {
          if (ok) dropViralPublishedFromQueue(docId, markId, Number(waiting.at) || 0);
        });
      }
    }
    void fetchViralPublishedMarksFromGitHub(docId).then((remote) => {
      if (cancelled || !remote) return;
      const marks: Partial<Record<TrailerSlot, TrailerPublishedMark>> = {};
      for (const slot of TRAILER_SLOTS) {
        const m = remote.marks?.[viralTrailerMarkId(slot)];
        if (!m) continue;
        const nets = normalizePublishedNetworks(m.publishedNetworks);
        const pub = Boolean(m.published) || nets.length > 0;
        const mark: TrailerPublishedMark = {
          published: pub,
          publishedAt: pub ? m.publishedAt : undefined,
          ...(pub && nets.length > 0 ? { publishedNetworks: nets } : {}),
          at: Number(m.at) || 0,
        };
        marks[slot] = mark;
        // The Mac learns it too (it keeps the mark only if it is newer than its own)
        void sendViralPublishedMarkToMac(docId, viralTrailerMarkId(slot), mark);
      }
      setTrailerRemoteMarks({ docId, marks });
    });
    return () => {
      cancelled = true;
    };
  }, [selectedDocId]);
  useEffect(() => {
    if (sourceMode !== 'doc' || !selectedDocId) return;
    let cancelled = false;
    const shownDocId = viralShownDocIdRef.current || viralClipsDocIdRef.current;
    if (shownDocId && shownDocId !== selectedDocId) {
      setViralClips([]);
      setSelectedClipId('');
      setDocYoutubeUrl(String((documentaries.find((d) => d.id === selectedDocId) as any)?.youtubeUrl || ''));
      setDocStyle(null);
      setDocStyleLocked(false);
      setDocClipSpeed(1);
      viralShownDocIdRef.current = '';
    }
    viralClipsDocIdRef.current = '';
    setViralOffline(false);
    // The wait between two tries ends early when the page comes back to the screen (the phone was unlocked, or
    // the browser reopened): that is when the Mac has usually just been turned on
    let endWait: (() => void) | null = null;
    let cameBack = false;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      cameBack = true;
      endWait?.();
    };
    document.addEventListener('visibilitychange', onVisible);
    (async () => {
      let triedPublicCopy = false;
      // The page reloads itself right after a server update, while the server may still be starting:
      // keep asking instead of showing an empty list (the clips are still saved on the Mac). After a couple
      // of failed tries the texts kept on GitHub are shown meanwhile; the Mac keeps being asked, more slowly.
      // (At once when the Mac already failed to answer for another documentary a moment ago.)
      for (let attempt = 0; !cancelled; attempt++) {
        if ((attempt === 2 || viralMacSeemsOff) && !triedPublicCopy) {
          triedPublicCopy = true;
          try {
            const safeId = selectedDocId.replace(/[^a-zA-Z0-9_-]+/g, '_');
            const copyResp = await fetch(`${import.meta.env.BASE_URL}data/viral_clips_${safeId}.json?t=${Date.now()}`, {
              cache: 'no-store',
            });
            const copy = copyResp.ok ? await copyResp.json() : null;
            const copyClips = Array.isArray(copy?.clips) ? copy.clips : [];
            if (!cancelled && copyClips.length > 0 && !viralClipsDocIdRef.current) {
              const docFallbackYt = String((documentaries.find((d) => d.id === selectedDocId) as any)?.youtubeUrl || '');
              setDocYoutubeUrl(String(copy.youtubeUrl || docFallbackYt));
              setDocStyle(normalizeViralStyle(copy.docStyle));
              setDocClipSpeed(normalizeViralClipSpeed(copy.clipSpeed));
              setViralClips(
                applyViralPublishedMarks(
                  copyClips.map((c: any) => ({
                    ...c,
                    words: [],
                    transcriptExcerpt: '',
                    hashtags: limitHashtags(c?.hashtags || '', VIRAL_HASHTAG_SAVED_MAX),
                    pinnedComment: viralCommentQuestionOnly(c?.pinnedComment || '') || String(c?.pinnedComment || ''),
                  })),
                  readViralPublishedQueue()[selectedDocId]
                )
              );
              // Opens on the clip chosen last: the one this device remembers, or the one the copy carries
              // (chosen on any device before the Mac went off), whichever was chosen later
              const hasClip = (id: string) => Boolean(id) && copyClips.some((c: any) => String(c?.id || '') === id);
              const remembered = readViralLastClip(selectedDocId);
              const copyChoice: ViralLastClip = {
                id: String(copy?.selectedClipId || ''),
                at: Number(copy?.selectedClipAt) || 0,
              };
              const lastChoice =
                remembered && hasClip(remembered.id) && (remembered.at >= copyChoice.at || !hasClip(copyChoice.id))
                  ? remembered
                  : hasClip(copyChoice.id)
                  ? copyChoice
                  : { id: String(copyClips[0].id), at: 0 };
              // ...unless a clip is published: then the one after the last published
              const nextId = nextClipAfterLastPublished(
                applyViralPublishedMarks(copyClips as Array<{ id: string }>, readViralPublishedQueue()[selectedDocId])
              );
              const choice = nextId && hasClip(nextId) ? { id: nextId, at: lastChoice.at } : lastChoice;
              // Read, not chosen now: its moment stays the one it was chosen at
              selectedClipSeenRef.current = choice.id;
              selectedClipAtRef.current = choice.at;
              viralShownDocIdRef.current = selectedDocId;
              setSelectedClipId(choice.id);
              setViralOffline(true);
              viralMacSeemsOff = true;
              // Marks made from any device while the Mac is off
              void fetchViralPublishedMarksFromGitHub(selectedDocId).then((remote) => {
                if (cancelled || !remote || viralClipsDocIdRef.current) return;
                setViralClips((prev) => applyViralPublishedMarks(prev, remote.marks));
              });
            }
          } catch {}
        }
        try {
          // (an address that no longer exists can leave the request hanging: it is dropped after 12 s)
          const savedCtrl = new AbortController();
          const savedStop = window.setTimeout(() => savedCtrl.abort(), 12000);
          let data: any = null;
          try {
            const resp = await fetch(viralApi(`/api/viral-clips/saved?docId=${encodeURIComponent(selectedDocId)}`), {
              cache: 'no-store',
              signal: savedCtrl.signal,
            });
            data = resp.ok ? await resp.json() : null;
          } finally {
            window.clearTimeout(savedStop);
          }
          if (cancelled) return;
          if (!data?.ok) throw new Error('not ready');
          // Marks made while the Mac was off go onto its list now (and are saved there by the effect below):
          // the ones still waiting on this device, and then the ones kept on GitHub by any device
          const saved = applyViralPublishedMarks<any>(
            Array.isArray(data.clips) ? data.clips : [],
            readViralPublishedQueue()[selectedDocId]
          );
          // Each waiting mark is sent to the Mac on its own and stops waiting only when the Mac has it
          {
            const docIdOfQueue = selectedDocId;
            for (const [clipId, mark] of Object.entries(readViralPublishedQueue()[docIdOfQueue] || {})) {
              void sendViralPublishedMarkToMac(docIdOfQueue, clipId, mark).then((ok) => {
                if (ok) dropViralPublishedFromQueue(docIdOfQueue, clipId, Number(mark.at) || 0);
              });
            }
          }
          void fetchViralPublishedMarksFromGitHub(selectedDocId).then((remote) => {
            if (cancelled || !remote || viralClipsDocIdRef.current !== selectedDocId) return;
            setViralClips((prev) => applyViralPublishedMarks(prev, remote.marks));
          });
          viralClipsDocIdRef.current = selectedDocId;
          viralShownDocIdRef.current = selectedDocId;
          viralMacSeemsOff = false;
          viralMacMissSince = 0;
          setViralOffline(false);
          // The Mac is back after not answering: what is read from it only once is read again now (the video,
          // the real voice times and scene cuts of this documentary, its look)
          if (attempt > 0) {
            if (docSourceFromMacRef.current !== selectedDocId) void loadDocSourceRef.current(selectedDocId);
            setMacBackTick((t) => t + 1);
          }
          const docFallbackYt = String((documentaries.find((d) => d.id === selectedDocId) as any)?.youtubeUrl || '');
          setDocYoutubeUrl(String(data.youtubeUrl || docFallbackYt));
          setDocStyle(normalizeViralStyle(data.docStyle));
          setDocStyleLocked(Boolean(data.docStyleLocked));
          setDocClipSpeed(normalizeViralClipSpeed(data.clipSpeed));
          if (data.pendingGeminiAnswer?.text && Number(data.pendingGeminiAnswer.at) > appliedGeminiAnswerAtRef.current) {
            pendingGeminiAnswerRef.current = {
              docId: selectedDocId,
              text: String(data.pendingGeminiAnswer.text),
              at: Number(data.pendingGeminiAnswer.at),
            };
            setPendingGeminiTick((t) => t + 1);
          }
          if (saved.length > 0) {
            // Lists saved before the 5-hashtag rule can carry 6 or more: keep at most 5 (3 for clips made since 12/18/2026)
            // Older lists also carry a YouTube line in the pinned comment: it is kept as the question alone
            // (the box then shows what the clip really carries; the link is added when copying for Facebook)
            setViralClips(
              saved.map((c: any) => ({
                ...c,
                hashtags: limitHashtags(c?.hashtags || '', VIRAL_HASHTAG_SAVED_MAX),
                pinnedComment: viralCommentQuestionOnly(c?.pinnedComment || '') || String(c?.pinnedComment || ''),
              }))
            );
            const macSel = saved.find((c: any) => c.id === data.selectedClipId) || saved[0];
            const macSelAt = Number(data.selectedClipAt) || 0;
            // A clip chosen on this device while the Mac was off, later than the Mac's choice: it stays, and
            // the save below takes it to the Mac with its moment
            const remembered = readViralLastClip(selectedDocId);
            const rememberedSel =
              remembered && remembered.at > macSelAt ? saved.find((c: any) => c.id === remembered.id) || null : null;
            // ...unless a clip is published: then the one after the last published (marks made on another device
            // while the Mac was off count too)
            const nextId = nextClipAfterLastPublished(
              applyViralPublishedMarks(saved as Array<{ id: string }>, readViralPublishedQueue()[selectedDocId])
            );
            const sel = (nextId && saved.find((c: any) => c.id === nextId)) || rememberedSel || macSel;
            const selAt = rememberedSel && remembered ? remembered.at : macSelAt;
            // The clip chosen last on any device, with the moment it was chosen
            selectedClipSeenRef.current = sel.id;
            selectedClipAtRef.current = selAt;
            // This device keeps it too, for when the Mac is off
            writeViralLastClip(selectedDocId, sel.id, selAt);
            setSelectedClipId(sel.id);
            setPlayheadSec(Number(sel.startSec) || 0);
          }
          return;
        } catch {
          if (cancelled) return;
          // The Mac may be awake again under a new address: look for it meanwhile (the search can take many
          // seconds, so the tries and the copy of the texts do not wait for it), and when found ask again at once
          const justCameBack = cameBack;
          cameBack = false;
          void viralLookForMac(justCameBack).then((found) => {
            if (found && !cancelled) endWait?.();
          });
          await new Promise<void>((resolve) => {
            const done = () => {
              window.clearTimeout(timer);
              endWait = null;
              resolve();
            };
            const timer = window.setTimeout(done, attempt < 40 ? 3000 : 10000);
            endWait = done;
          });
        }
      }
      // Never saves over the Mac's list unless it was read (the ref stays empty)
    })();
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      endWait?.();
    };
  }, [sourceMode, selectedDocId]);
  // When the selection changes on THIS device (not when it is read from the Mac) its moment is noted: the Mac
  // keeps the choice made last, whichever device saves
  useEffect(() => {
    if (!selectedClipId || selectedClipId === selectedClipSeenRef.current) return;
    selectedClipSeenRef.current = selectedClipId;
    selectedClipAtRef.current = Date.now();
    // Remembered on this device as well (the only place that keeps it while the Mac is off)
    if (sourceMode === 'doc' && viralShownDocIdRef.current) {
      writeViralLastClip(viralShownDocIdRef.current, selectedClipId, selectedClipAtRef.current);
    }
  }, [selectedClipId]);
  // The list (short on a phone) scrolls by itself to the selected clip, without moving the page
  useEffect(() => {
    const box = clipListBoxRef.current;
    const item = box?.querySelector<HTMLElement>('[data-viral-clip-selected="1"]');
    if (!box || !item) return;
    const top = item.offsetTop; // the box is the items' positioned parent
    const headH = 44;
    if (top - headH < box.scrollTop || top + item.offsetHeight > box.scrollTop + box.clientHeight) {
      box.scrollTop = Math.max(0, top - headH);
    }
  }, [selectedClipId, viralClips.length]);
  useEffect(() => {
    const docId = viralClipsDocIdRef.current;
    if (sourceMode !== 'doc' || !docId || docId !== selectedDocId) return;
    if (viralSaveTimerRef.current) window.clearTimeout(viralSaveTimerRef.current);
    viralSaveTimerRef.current = window.setTimeout(() => {
      fetch(viralApi('/api/viral-clips/saved'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId,
          clips: viralClips,
          selectedClipId,
          selectedClipAt: selectedClipAtRef.current,
          youtubeUrl: docYoutubeUrl,
          docStyle,
          docStyleLocked,
          clearPendingGeminiAt: appliedGeminiAnswerAtRef.current || undefined,
        }),
      }).catch(() => {});
    }, 800);
  }, [viralClips, selectedClipId, docYoutubeUrl, docStyle, docStyleLocked]);
  // Designs the other documentaries already have (asked again right before each order to Gemini)
  const fetchOtherDocStyles = async (): Promise<Array<{ docId: string; title: string; style: ViralDocStyle }>> => {
    try {
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 5000);
      const resp = await fetch(viralApi(`/api/viral-clips/styles?exceptDocId=${encodeURIComponent(selectedDocId || '')}`), {
        cache: 'no-store',
        signal: ctrl.signal,
      });
      window.clearTimeout(timer);
      const data = resp.ok ? await resp.json() : null;
      const list = (Array.isArray(data?.styles) ? data.styles : [])
        .map((x: any) => ({ docId: String(x?.docId || ''), title: String(x?.title || ''), style: normalizeViralStyle(x?.style) }))
        .filter((x: any) => x.docId && x.style) as Array<{ docId: string; title: string; style: ViralDocStyle }>;
      setOtherDocStyles(list);
      return list;
    } catch {
      return otherDocStylesRef.current;
    }
  };
  useEffect(() => {
    if (sourceMode !== 'doc' || !selectedDocId) {
      setOtherDocStyles([]);
      return;
    }
    void fetchOtherDocStyles();
  }, [sourceMode, selectedDocId]);
  /** A change made by hand to the design (from the classic look when there is none yet). */
  const changeDocStyle = (patch: Partial<ViralDocStyle>) => {
    setDocStyle((prev) => normalizeViralStyle({ ...(prev || VIRAL_PLAIN_STYLE), ...patch, source: 'manual', reason: '' }));
  };
  // Another documentary with exactly this combination (the whole combination must never repeat)
  const docStyleTwin = useMemo(() => {
    if (!docStyle) return null;
    const sig = viralStyleSignature(docStyle);
    return otherDocStyles.find((o) => viralStyleSignature(o.style) === sig) || null;
  }, [docStyle, otherDocStyles]);

  // Upload Local Video Handler
  const handleUploadLocalVideo = async (file: File) => {
    setIsLoadingSource(true);
    setSourceStatusMsg(`Subiendo y transcribiendo "${file.name}" con IA...`);
    try {
      const form = new FormData();
      form.append('video', file);
      const resp = await fetch(viralApi('/api/viral-clips/upload-video'), {
        method: 'POST',
        body: form,
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || 'Error al procesar el video.');
      }
      setSourceTitle(data.fileName || file.name);
      setSourceVideoUrl(data.videoUrl);
      setSourceLocalPath(data.localFilePath);
      setSourceDurationSec(Number(data.durationSec) || 60);
      setTranscriptEstimated(false);
      setTranscriptSegments(Array.isArray(data.transcriptSegments) ? data.transcriptSegments : []);
      setSceneCuts([]);
      setSourceStatusMsg(
        `✅ Video "${file.name}" cargado (${formatMMSS(data.durationSec)}) • ${
          (data.transcriptSegments || []).length
        } frases transcritas.`
      );
    } catch (err: any) {
      alert('Error al subir video: ' + (err?.message || 'Error desconocido'));
      setSourceStatusMsg('❌ No se pudo procesar el archivo de video.');
    } finally {
      setIsLoadingSource(false);
    }
  };

  // Ingest YouTube Link Handler
  const handleIngestYoutube = async () => {
    if (!youtubeUrlInput.trim()) {
      alert('Pega primero un enlace de YouTube.');
      return;
    }
    setIsLoadingSource(true);
    setSourceStatusMsg(
      'Descargando video de YouTube en alta definición y extrayendo transcripción con marcas de tiempo...'
    );
    try {
      const resp = await fetch(viralApi('/api/viral-clips/ingest-youtube'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ youtubeUrl: youtubeUrlInput.trim() }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || 'Error descargando video de YouTube.');
      }
      setSourceTitle(data.title || 'YouTube Video');
      setSourceVideoUrl(data.videoUrl);
      setSourceLocalPath(data.localFilePath);
      setSourceDurationSec(Number(data.durationSec) || 120);
      setTranscriptEstimated(false);
      setTranscriptSegments(Array.isArray(data.transcriptSegments) ? data.transcriptSegments : []);
      setSceneCuts([]);
      if (data.sourceYoutubeUrl) {
        setIgConfig((prev) => ({
          ...prev,
          autoDm: { ...prev.autoDm, destinationUrl: data.sourceYoutubeUrl },
        }));
      }
      setSourceStatusMsg(
        `✅ YouTube cargado: "${data.title}" (${formatMMSS(data.durationSec)}) • ${
          (data.transcriptSegments || []).length
        } segmentos listos.`
      );
    } catch (err: any) {
      alert('Error con el enlace de YouTube: ' + (err?.message || 'Error desconocido'));
      setSourceStatusMsg('❌ Error al descargar el enlace de YouTube.');
    } finally {
      setIsLoadingSource(false);
    }
  };

  const buildViralClipsFromList = (list: any[], origin: 'gemini' | 'local'): ViralClipSuggestion[] =>
    list.map((c: any, idx: number): ViralClipSuggestion => {
      // Gemini may give the clip as several pieces in order (cuts allowed): the clip spans from the first to the last
      const givenPieces: Array<{ startSec: number; endSec: number }> = (Array.isArray(c.segments) ? c.segments : [])
        .map((r: any) =>
          Array.isArray(r)
            ? { startSec: Number(r[0]), endSec: Number(r[1]) }
            : { startSec: Number(r?.startSec ?? r?.start), endSec: Number(r?.endSec ?? r?.end) }
        )
        .filter((r: any) => Number.isFinite(r.startSec) && Number.isFinite(r.endSec) && r.endSec > r.startSec);
      // Gemini's clips are moved to whole sentences, without the forbidden lines
      const wholeClip = { startSec: Number(c.startSec), endSec: Number(c.endSec) };
      const rawPieces: Array<{ startSec: number; endSec: number }> =
        origin === 'gemini'
          ? snapViralPiecesToSentences(
              givenPieces.length > 0
                ? givenPieces
                : Number.isFinite(wholeClip.startSec) && wholeClip.endSec > wholeClip.startSec
                  ? [wholeClip]
                  : [],
              transcriptSegments,
              sceneCuts
            )
          : givenPieces;
      let st = Math.max(
        0,
        rawPieces.length > 0 ? Math.min(...rawPieces.map((r) => r.startSec)) : Number(c.startSec) || 0
      );
      let en = Math.max(
        st + 15,
        rawPieces.length > 0 ? Math.max(...rawPieces.map((r) => r.endSec)) : Number(c.endSec) || st + 40
      );
      let pieces = normalizeViralSegments({ startSec: st, endSec: en, segments: rawPieces });
      // More than one minute as it is really played (its pauses taken out, the clip speed): a short one takes
      // the whole sentences that follow it (src/utils/viralMinDuration.ts)
      if (origin === 'gemini' && !transcriptEstimated && transcriptSegments.length > 0) {
        const longer = lengthenViralClipToMin(
          { startSec: st, endSec: en, segments: pieces },
          { docSentences: transcriptSegments, speed: clipSpeed, isForbidden: isViralForbiddenLine }
        );
        if (longer) {
          st = longer.times.startSec;
          en = longer.times.endSec;
          pieces = normalizeViralSegments({ startSec: st, endSec: en, segments: longer.times.segments });
        }
      }
      const overlapping = transcriptSegments.filter((s) => s.end > st && s.start < en);
      const words: WordTimestamp[] = [];
      for (const seg of overlapping) {
        const wList = seg.words || buildWordsFromSegmentClient(seg.text, seg.start, seg.end);
        for (const w of wList) {
          if (w.end > st && w.start < en) words.push(w);
        }
      }
      return {
        id: `vc-${Date.now()}-${idx}`,
        rank: idx + 1,
        title: c.title || `Clip Viral #${idx + 1}`,
        viralityScore: Number(c.viralityScore) || 94 - idx * 2,
        scoreBreakdown: { hook: 95, retention: 92, emotion: 94, completeness: 91 },
        viralityReason: c.viralityReason || 'Alto potencial de retención.',
        structureMode: 'continuous',
        startSec: st,
        endSec: en,
        durationSec: Number(viralSegmentsDurationSec(pieces).toFixed(1)),
        segments: pieces.length > 1 ? pieces : undefined,
        hookBannerText: String(c.hookBannerText || c.title || '').toUpperCase(),
        socialCaption: c.socialCaption || '',
        hashtags: limitHashtags(c.hashtags || '#HistoriaMedieval #DatosCuriosos #CulturaGeneral'),
        pinnedComment: String(c.pinnedComment || '').trim(),
        // Both languages' texts (12/09/2026): the selector swaps them (English first since 12/10/2026, see below)
        lang: 'es' as ViralLang,
        textsByLang: (() => {
          const es = cleanViralClipLangTexts({
            title: c.title,
            hookBannerText: String(c.hookBannerText || c.title || '').toUpperCase(),
            socialCaption: c.socialCaption,
            hashtags: limitHashtags(c.hashtags || ''),
            pinnedComment: c.pinnedComment,
          });
          const enRaw = cleanViralClipLangTexts(c.en);
          const en = enRaw
            ? {
                ...enRaw,
                ...(enRaw.hookBannerText ? { hookBannerText: enRaw.hookBannerText.toUpperCase() } : {}),
                ...(enRaw.hashtags ? { hashtags: limitHashtags(enRaw.hashtags) } : {}),
              }
            : null;
          return { ...(es ? { es } : {}), ...(en ? { en } : {}) };
        })(),
        transcriptExcerpt: overlapping.map((o) => o.text).join(' '),
        words,
        wordsSource: transcriptEstimated ? 'estimated' : 'real',
        reframeMode: 'center_fill',
        focusX: 50,
        captionStyle: 'yellow_white',
        origin,
      };
    }).map((clip) => {
      // English by default (12/10/2026, the user's choice): a new clip starts with its English texts when Gemini
      // gave them (its fields always hold the language it is in); without them it stays in Spanish
      const en = clip.textsByLang?.en;
      return en && (en.title || en.hookBannerText) ? { ...clip, ...en, lang: 'en' as ViralLang } : clip;
    });

  // Order for Gemini Web: a documentary's goes to ITS Gemini chat (same conversation as its stages, so
  // Gemini knows the documentary); other sources (MP4, YouTube link) use a new chat. The answer comes back to
  // this screen (VIRAL_CLIPS_GEMINI_STAGE), never into a stage.
  // An order to Gemini Web. Gemini is written to by the Chrome extension, which only lives in the Mac's
  // Chrome: there the order goes straight to it. On any other device (the iPhone) it is left with the Mac,
  // whose extension picks it up, and the answer comes back through the Mac.
  const remoteGeminiOrderRef = useRef<{ commandId: string; docId: string; startedAt: number; said: string } | null>(null);
  const [remoteGeminiOrderTick, setRemoteGeminiOrderTick] = useState<number>(0);
  const dispatchViralGeminiOrder = (payload: any) => {
    if (isHuellasExtensionDetected()) {
      sendCommandToWebBridge('GEMINI', payload);
      return;
    }
    const docId = String(payload?.docId || '');
    if (!docId) {
      window.setTimeout(() => {
        setIsWaitingGeminiClips(false);
        setActionToast(
          '⚠️ Desde este dispositivo solo se pueden pedir a Gemini los clips de un documental. Para un MP4 o un enlace, hazlo en Chrome de la Mac.'
        );
      }, 0);
      return;
    }
    void (async () => {
      try {
        const resp = await fetch(viralApi('/api/viral-clips/gemini-order'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ docId, payload }),
        });
        const data = resp.ok ? await resp.json() : null;
        if (!data?.ok || !data.commandId) throw new Error(data?.error || 'sin respuesta');
        remoteGeminiOrderRef.current = { commandId: String(data.commandId), docId, startedAt: Date.now(), said: '' };
        setRemoteGeminiOrderTick((t) => t + 1);
        setActionToast('📡 Pedido entregado a la Mac: su Chrome se lo pasa a Gemini. La respuesta llegará aquí sola.');
      } catch {
        remoteGeminiOrderRef.current = null;
        setIsWaitingGeminiClips(false);
        setActionToast(
          '⚠️ El pedido no salió: la Mac no responde. Desde este dispositivo Gemini se pide a través de la Mac (encendida y con Chrome abierto).'
        );
      }
    })();
  };
  // While an order left with the Mac is on its way: where it stands, and its answer as soon as it is in
  useEffect(() => {
    if (!remoteGeminiOrderRef.current) return;
    let stopped = false;
    const say = (key: string, text: string) => {
      const o = remoteGeminiOrderRef.current;
      if (!o || o.said === key) return;
      o.said = key;
      setActionToast(text);
    };
    const finish = (text?: string) => {
      remoteGeminiOrderRef.current = null;
      if (text) {
        setIsWaitingGeminiClips(false);
        setActionToast(text);
      }
    };
    const check = async () => {
      const o = remoteGeminiOrderRef.current;
      if (!o || stopped) return;
      const waitedMs = Date.now() - o.startedAt;
      try {
        const resp = await fetch(viralApi(`/api/viral-clips/gemini-order?commandId=${encodeURIComponent(o.commandId)}`), {
          cache: 'no-store',
        });
        const data = resp.ok ? await resp.json() : null;
        if (stopped || remoteGeminiOrderRef.current !== o || !data?.ok) return;
        if (data.status === 'answered') {
          finish();
          void fetchPendingGeminiAnswer(o.docId);
          return;
        }
        if (data.status === 'failed') {
          finish(`⚠️ Gemini no completó el pedido${data.error ? `: ${String(data.error).slice(0, 140)}` : '.'} Vuelve a pedirlo.`);
          return;
        }
        if (data.status === 'unknown') {
          finish('⚠️ La Mac se reinició y el pedido se perdió. Vuelve a pedirlo.');
          return;
        }
        if (data.status === 'claimed') {
          if (data.macUnattended && waitedMs > 3 * 60 * 1000) {
            say(
              'locked',
              '🔒 La Mac está bloqueada y Gemini se puede quedar a medias con la pantalla apagada. Si la respuesta no llega, desbloquea la Mac y vuelve a pedirlo.'
            );
          } else {
            say('claimed', '🤖 Chrome de la Mac ya le está escribiendo a Gemini. La respuesta llegará aquí sola.');
          }
        } else if (waitedMs > 25000 && (data.extensionSeenAgoMs === null || Number(data.extensionSeenAgoMs) > 20000)) {
          say(
            'no-chrome',
            '⏳ La Mac tiene el pedido, pero su Chrome todavía no lo recoge. Tiene que estar abierto, con la extensión de Huellas y una pestaña de Huellas Master.'
          );
        }
      } catch {}
      if (waitedMs > 12 * 60 * 1000) {
        finish('⚠️ Pasaron 12 minutos sin respuesta de Gemini. Si llega más tarde, aparecerá al volver a abrir este documental.');
      }
    };
    const timer = window.setInterval(() => void check(), 4000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [remoteGeminiOrderTick]);
  const buildGeminiViralPayload = (prompt: string, ctxDoc: any) => {
    const docChatUrl = String(ctxDoc?.geminiChatUrl || ctxDoc?.promptConfig?.GEMINI_CHAT_URL || '').trim();
    const useDocChat = Boolean(ctxDoc && docChatUrl);
    return {
      action: 'SEND_PROMPT',
      prompt,
      stageNumber: VIRAL_CLIPS_GEMINI_STAGE,
      taskType: 'VIRAL_CLIPS',
      // The answer comes back tagged with it and is stored under this documentary
      docId: sourceMode === 'doc' ? selectedDocId : '',
      videoName: useDocChat ? String(ctxDoc?.geminiChatTitle || ctxDoc?.title || '') : '',
      deepResearchVideoName: '',
      geminiChatUrl: useDocChat ? docChatUrl : '',
      geminiDeepResearchChatUrl: '',
      notebookName: useDocChat ? 'Huellas de la Humanidad' : '',
      standaloneNewChat: !useDocChat,
      noNotebook: !useDocChat,
      enableHighModel: false,
      enableArgonLow: true,
      enableCarbonLow: true,
      preferredModel: 'CARBON_4_LOW',
      thinkingLevel: 'LOW',
      enableDeepResearch: false,
      enableCreateImage: false,
      autoSubmit: true,
      focusTab: false,
    } as any;
  };
  // The design alone, for a documentary that already has its clips: Gemini chooses it from what the
  // documentary is about and the clip list is not touched
  const requestDocStyleFromGemini = async () => {
    const ctxDoc: any = sourceMode === 'doc' ? documentaries.find((d) => d.id === selectedDocId) || null : null;
    if (!ctxDoc) return;
    const others = await fetchOtherDocStyles();
    const ctxLines = [
      ctxDoc?.clip1Line2Hook ? `What the documentary reveals: "${ctxDoc.clip1Line2Hook}"` : '',
      ctxDoc?.historicalTime ? `Era: ${ctxDoc.historicalTime}` : '',
      ctxDoc?.historicalLocation ? `Place: ${ctxDoc.historicalLocation}` : '',
      ctxDoc?.clip1Line1LocationTime ? `Setting: ${ctxDoc.clip1Line1LocationTime}` : '',
    ].filter(Boolean);
    const clipTitles = viralClips
      .slice(0, 12)
      .map((c) => String(c.hookBannerText || c.title || '').trim())
      .filter(Boolean);
    const prompt =
      `Act as the art director of a history channel's viral short videos. Choose the on-screen design for the viral clips of the documentary "${
        (ctxDoc?.publishTitle as string) || ctxDoc?.title || sourceTitle
      }".` +
      (ctxLines.length ? ` DOCUMENTARY CONTEXT: ${ctxLines.join('; ')}.` : '') +
      (clipTitles.length ? ` On-screen titles of its clips: ${clipTitles.map((t) => `"${t}"`).join('; ')}.` : '') +
      buildViralStyleRequest(others.map((o) => ({ title: o.title, style: o.style }))) +
      ` Return ONLY a valid JSON object (no markdown, no commentary) with that single top-level key: {"style":{...}}.`;
    const payload = buildGeminiViralPayload(prompt, ctxDoc);
    geminiViralOrderRef.current = { payload, attempts: 1, styleOnly: true };
    dispatchViralGeminiOrder(payload);
    setIsWaitingGeminiClips(true);
    setActionToast('🎨 Pedido a Gemini Web: el diseño de este documental. Cuando responda, se aplicará aquí solo.');
  };

  // Respuesta de Gemini Web al botón "Gemini Web (Gratis)": se convierte en la lista de clips, igual que
  // el análisis local. Llega marcada con VIRAL_CLIPS_GEMINI_STAGE y nunca se guarda como resultado de una etapa.
  const transcriptSegmentsRef = useRef<TranscriptSegmentItem[]>([]);
  transcriptSegmentsRef.current = transcriptSegments;
  const geminiViralOrderRef = useRef<{ payload: any; attempts: number; styleOnly?: boolean } | null>(null);
  const applyGeminiViralResponseRef = useRef<(text: string) => boolean>(() => false);
  // Instant of the stored Gemini answer turned into the list on screen (the next save clears it on the Mac)
  const appliedGeminiAnswerAtRef = useRef<number>(0);
  applyGeminiViralResponseRef.current = (text: string): boolean => {
    setIsWaitingGeminiClips(false);
    if (sourceMode === 'doc' && selectedDocId) viralClipsDocIdRef.current = selectedDocId;
    let parsedList: any[] = [];
    let parsedStyle: ViralDocStyle | null = null;
    let parsedGraphicsText: any = null;
    try {
      const raw = String(text || '');
      const parsed =
        jsonInAnswer(raw, (v) => Array.isArray(v.clips) && v.clips.some((c: any) => c && typeof c === 'object')) ||
        jsonInAnswer(raw, (v) => [v.style, v.graphicsText].some((x) => x && typeof x === 'object'));
      parsedList = Array.isArray(parsed?.clips) ? parsed.clips : [];
      parsedGraphicsText = parsed?.graphicsText && typeof parsed.graphicsText === 'object' ? parsed.graphicsText : null;
      // The word being spoken takes the colour of the title's last line (the user's rule, 12/07/2026); it stays
      // changeable by hand afterwards
      parsedStyle =
        parsed?.style && typeof parsed.style === 'object'
          ? normalizeViralStyle({
              ...parsed.style,
              // (and the captions take the title's own colour)
              captionColor: parsed.style.titleColor || parsed.style.captionColor,
              captionActiveColor: parsed.style.titleAccentColor || parsed.style.captionActiveColor,
              source: 'gemini',
            })
          : null;
    } catch {
      parsedList = [];
    }
    // The graphics' texts in the other language came with the clips (12/09/2026): kept for the clips in it
    let styleNote = '';
    if (parsedGraphicsText && sourceMode === 'doc' && selectedDocId && viralGraphicsCfg.docId === selectedDocId) {
      const gLang: ViralLang = docLanguage === 'en' ? 'es' : 'en';
      const got = readViralGraphicsTranslation(parsedGraphicsText, viralGraphicsCfg.list);
      const n = Object.keys(got).length;
      if (n > 0) {
        const docId = selectedDocId;
        setViralGraphicsCfg((prev) =>
          prev.docId === docId
            ? { ...prev, textsByLang: { ...(prev.textsByLang || {}), [gLang]: { ...(prev.textsByLang?.[gLang] || {}), ...got } } }
            : prev
        );
        fetch(viralApi('/api/viral-clips/graphics'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ docId, textsByLang: { [gLang]: got } }),
        }).catch(() => {});
        styleNote += ` ${n} gráfico${n === 1 ? '' : 's'} del documental ya ${n === 1 ? 'tiene' : 'tienen'} su texto en ${gLang === 'en' ? 'inglés' : 'español'}.`;
      }
    }
    // The documentary's design, when Gemini sends one and it is not fixed: never the whole combination of
    // another documentary (its animations change if it comes out identical)
    // (an older answer's design is ignored: the look comes from the documentary's one design, Etapa 12)
    const takesClipsStyle = false as boolean;
    if (takesClipsStyle && parsedStyle && sourceMode === 'doc' && !docStyleLockedRef.current) {
      const unique = makeViralStyleUnique(
        parsedStyle,
        otherDocStylesRef.current.map((o) => viralStyleSignature(o.style))
      );
      setDocStyle(unique.style);
      styleNote += ` Diseño propio: ${viralFontById(unique.style.titleFont).label}.`;
    }
    const styleOnlyOrder = Boolean(geminiViralOrderRef.current?.styleOnly);
    if (styleOnlyOrder || (parsedStyle && parsedList.length === 0)) {
      // An order for the design alone: the clip list stays as it is
      if (styleNote) {
        geminiViralOrderRef.current = null;
        setActionToast(`🎨 Gemini eligió el diseño de este documental.${styleNote}`);
        return true;
      }
      const pendingStyle = geminiViralOrderRef.current;
      if (pendingStyle && pendingStyle.attempts < 2) {
        pendingStyle.attempts += 1;
        dispatchViralGeminiOrder(pendingStyle.payload);
        setIsWaitingGeminiClips(true);
        setActionToast('🔁 La respuesta de Gemini llegó incompleta; la pido otra vez...');
        return false;
      }
      geminiViralOrderRef.current = null;
      setActionToast(
        docStyleLockedRef.current
          ? '🔒 El diseño de este documental está fijado: quita el candado para que Gemini lo cambie.'
          : '⚠️ Gemini respondió, pero sin un diseño que se pueda leer. Vuelve a pedirlo.'
      );
      return false;
    }
    const segs = transcriptSegmentsRef.current;
    const spanEnd = segs.length > 0 ? segs[segs.length - 1].end : 0;
    // A clip may come as pieces only ("segments"): its range runs from the first piece to the last
    const pieceBounds = (c: any): { st: number; en: number } => {
      const ps = (Array.isArray(c?.segments) ? c.segments : [])
        .map((r: any) => (Array.isArray(r) ? [Number(r[0]), Number(r[1])] : [Number(r?.startSec ?? r?.start), Number(r?.endSec ?? r?.end)]))
        .filter((r: number[]) => Number.isFinite(r[0]) && Number.isFinite(r[1]) && r[1] > r[0]);
      if (ps.length > 0) return { st: Math.min(...ps.map((r: number[]) => r[0])), en: Math.max(...ps.map((r: number[]) => r[1])) };
      return { st: Number(c?.startSec), en: Number(c?.endSec) };
    };
    const valid = parsedList.filter((c) => {
      const { st, en } = pieceBounds(c);
      return Number.isFinite(st) && Number.isFinite(en) && en > st + 5 && st >= 0 && st < spanEnd;
    });
    if (valid.length === 0) {
      // A veces la extensión captura la respuesta antes de que Gemini termine: se reenvía una vez sola
      const pending = geminiViralOrderRef.current;
      if (pending && pending.attempts < 2) {
        pending.attempts += 1;
        dispatchViralGeminiOrder(pending.payload);
        setIsWaitingGeminiClips(true);
        setActionToast('🔁 La respuesta de Gemini llegó incompleta; la pido otra vez...');
        return false;
      }
      setActionToast('⚠️ Gemini respondió, pero sin una lista de clips que se pueda leer. Vuelve a pulsar "Gemini Web (Gratis)".');
      return false;
    }
    geminiViralOrderRef.current = null;
    const built = buildViralClipsFromList(
      valid.sort((a, b) => (Number(b.viralityScore) || 0) - (Number(a.viralityScore) || 0)),
      'gemini'
    );
    // Clips already posted are kept, first and in their order (their number and their file do not change);
    // the new ones go after them
    const keptPublished = sourceMode === 'doc' ? viralClips.filter((c) => c.published) : [];
    const keptIds = new Set(keptPublished.map((c) => c.id));
    const fresh = built.filter((c) => !keptIds.has(c.id));
    setViralClips([...keptPublished, ...fresh]);
    const firstNew = fresh[0] || built[0];
    // After moving the edges to whole sentences a clip may end up shorter than asked: it is said, not hidden
    const askedMin = targetDurationRange === '15_30' ? 18 : targetDurationRange === '60_90' ? 62 : 30;
    const shortOnes = fresh.filter((c) => Number(c.durationSec) < askedMin);
    const shortNote = shortOnes.length
      ? ` ⚠️ ${shortOnes.length === 1 ? 'Quedó 1 clip' : `Quedaron ${shortOnes.length} clips`} por debajo de ${askedMin} s: ${shortOnes
          .map((c) => `#${keptPublished.length + fresh.indexOf(c) + 1} (${Math.round(Number(c.durationSec))} s)`)
          .join(', ')}.`
      : '';
    setSelectedClipId(firstNew.id);
    setPlayheadSec(firstNew.startSec);
    setActionToast(
      `✅ Gemini eligió ${fresh.length} clips. Ya están en la lista.${
        keptPublished.length ? ` Se conservan los ${keptPublished.length} ya publicados.` : ''
      }${shortNote}${styleNote}`
    );
    return true;
  };

  // Gemini's answer is stored on the Mac by the page as soon as it arrives (even if this screen was closed).
  // Here it is turned into the clip list: right away if this documentary is open, or the next time it is.
  const pendingGeminiAnswerRef = useRef<{ docId: string; text: string; at: number } | null>(null);
  const [pendingGeminiTick, setPendingGeminiTick] = useState<number>(0);
  const fetchPendingGeminiAnswer = async (docId: string) => {
    try {
      const resp = await fetch(viralApi(`/api/viral-clips/saved?docId=${encodeURIComponent(docId)}`), {
        cache: 'no-store',
      });
      const data = resp.ok ? await resp.json() : null;
      const p = data?.pendingGeminiAnswer;
      if (p?.text && Number(p.at) > appliedGeminiAnswerAtRef.current) {
        pendingGeminiAnswerRef.current = { docId, text: String(p.text), at: Number(p.at) };
        setPendingGeminiTick((t) => t + 1);
      }
    } catch {}
  };
  useEffect(() => {
    const p = pendingGeminiAnswerRef.current;
    if (!p || sourceMode !== 'doc' || p.docId !== selectedDocId) return;
    // The answer can only be checked against the narration once it is loaded (this documentary's own)
    if (transcriptSegments.length === 0 || transcriptDocIdRef.current !== selectedDocId) return;
    pendingGeminiAnswerRef.current = null;
    viralClipsDocIdRef.current = selectedDocId;
    if (applyGeminiViralResponseRef.current(p.text)) {
      appliedGeminiAnswerAtRef.current = p.at;
    }
  }, [pendingGeminiTick, transcriptSegments, selectedDocId, sourceMode]);
  useEffect(() => {
    const onAnswer = (ev: Event) => {
      const docId = String((ev as CustomEvent).detail?.docId || '');
      if (!docId || docId !== selectedDocId) return;
      // The Mac could not store the answer: it comes in the event itself
      const directText = String((ev as CustomEvent).detail?.text || '');
      // A trailer script is kept by the Mac (the Tráiler panel reads it from there): never a clip list
      if (/"trailer"\s*:/.test(directText)) {
        setActionToast('⚠️ Gemini escribió el guion del tráiler, pero la Mac no respondió para guardarlo. Vuelve a pedirlo con la Mac encendida.');
        return;
      }
      // Nor is a viral clip's recipe with new material (its panel reads it from the Mac)
      if (/"viralOriginal"\s*:/.test(directText)) {
        setActionToast('⚠️ Gemini escribió la receta, pero la Mac no respondió para guardarla. Vuelve a pedirla con la Mac encendida.');
        return;
      }
      if (directText.trim()) {
        pendingGeminiAnswerRef.current = { docId, text: directText, at: Date.now() };
        setPendingGeminiTick((t) => t + 1);
        return;
      }
      void fetchPendingGeminiAnswer(docId);
    };
    window.addEventListener('huellas-viral-gemini-answer', onAnswer);
    return () => window.removeEventListener('huellas-viral-gemini-answer', onAnswer);
  }, [selectedDocId]);
  useEffect(() => {
    const onExtensionMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || msg.source !== 'HUELLAS_EXTENSION') return;
      if (Number(msg.stageNumber) !== VIRAL_CLIPS_GEMINI_STAGE) return;
      // The answer itself is stored on the Mac by the page and arrives through 'huellas-viral-gemini-answer'
      if (msg.status === 'ERROR') {
        setIsWaitingGeminiClips(false);
        setActionToast(`⚠️ ${msg.message || 'Gemini Web no pudo completar el pedido.'}`);
      }
    };
    window.addEventListener('message', onExtensionMessage);
    return () => window.removeEventListener('message', onExtensionMessage);
  }, []);

  const handleRequestCloudMaster = async () => {
    if (!cloudOnlyMaster) return;
    setIsRequestingCloudMaster(true);
    try {
      const resp = await fetch(viralApi('/api/viral-clips/download-master'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: cloudOnlyMaster.path }),
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data.ok) {
        setCloudMasterRequested(true);
        if (data.alreadyLocal) void handleLoadDocumentarySource(selectedDocId);
        setActionToast(
          data.alreadyLocal
            ? '✅ El video maestro ya está en la Mac. Cargándolo...'
            : `☁️ Descarga pedida a iCloud (${(cloudOnlyMaster.sizeMB / 1024).toFixed(1)} GB). Tarda varios minutos; se cargará solo cuando termine.`
        );
      } else {
        setActionToast(`⚠️ ${data.error || 'No se pudo pedir la descarga a iCloud.'}`);
      }
    } catch {
      setActionToast('⚠️ No se pudo conectar con la Mac para pedir la descarga.');
    } finally {
      setIsRequestingCloudMaster(false);
    }
  };

  // Analyze & Generate OpusClip Viral Clips
  const handleAnalyzeViralClips = async () => {
    if (transcriptSegments.length === 0) {
      alert(
        'Primero selecciona un documental con guion, sube un video o pega un link de YouTube.'
      );
      return;
    }
    // Gemini's list is the good one: never replace it with the local engine by accident
    if (
      viralClipsOrigin(viralClips) === 'gemini' &&
      !window.confirm(
        'Los clips de la lista los eligió Gemini Web. ¿Reemplazarlos por el análisis local (títulos con las primeras palabras de la narración)?'
      )
    ) {
      return;
    }
    setIsAnalyzingViral(true);
    // A new analysis belongs to the documentary selected now (it is saved under it)
    if (sourceMode === 'doc' && selectedDocId) viralClipsDocIdRef.current = selectedDocId;
    try {
      const resp = await fetch(viralApi('/api/viral-clips/analyze'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: sourceTitle,
          durationSec: sourceDurationSec,
          transcriptSegments,
          targetDurationRange,
          clipCount: desiredClipCount > 0 ? desiredClipCount : 'auto',
          structurePreference,
          customTopicFilter,
          autoDmKeyword: igConfig.autoDm.keyword || 'HUELLAS',
        }),
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data.ok && Array.isArray(data.clips) && data.clips.length > 0) {
          setViralClips(
            data.clips.map((c: ViralClipSuggestion) => ({
              ...c,
              hashtags: limitHashtags(c.hashtags || ''),
              origin: 'local' as const,
            }))
          );
          setSelectedClipId(data.clips[0].id);
          setPlayheadSec(data.clips[0].startSec);
          if (data.autoCountReason) setActionToast(`🤖 Auto: ${data.autoCountReason}`);
          setIsAnalyzingViral(false);
          return;
        }
      }

      // Fallback client-side 100% Free Local OpusClip Virality Scorer (zero paid Gemini API calls)
      const list: any[] = [];
      const minDur =
        targetDurationRange === '15_30' ? 18 : targetDurationRange === '60_90' ? 62 : 30;
      const maxDur =
        targetDurationRange === '15_30' ? 32 : targetDurationRange === '60_90' ? 90 : 58;
      const totalSpan = Math.max(
        60,
        transcriptSegments[transcriptSegments.length - 1].end - transcriptSegments[0].start
      );
      const fallbackCount =
        desiredClipCount > 0 ? desiredClipCount : Math.max(3, Math.floor(totalSpan / 75));
      const stepSec = Math.max(15, (totalSpan - minDur) / Math.max(1, fallbackCount));
      for (let k = 0; k < fallbackCount; k++) {
        const approxStart = transcriptSegments[0].start + k * stepSec;
        const startSegIdx = Math.max(
          0,
          transcriptSegments.findIndex((s) => s.start >= approxStart)
        );
        const startSeg = transcriptSegments[startSegIdx] || transcriptSegments[0];
        let endSeg = startSeg;
        for (let m = startSegIdx; m < transcriptSegments.length; m++) {
          endSeg = transcriptSegments[m];
          if (endSeg.end - startSeg.start >= minDur) break;
        }
        const st = startSeg.start;
        const en = Math.min(startSeg.start + maxDur, Math.max(st + minDur, endSeg.end));
        const firstWords = startSeg.text
          .split(/\s+/)
          .slice(0, 6)
          .join(' ')
          .replace(/[.,;:!?]+$/g, '');
        list.push({
          title: firstWords || `Clip Viral #${k + 1}`,
          viralityScore: Math.max(82, 97 - k * 2),
          viralityReason:
            'Fragmento con apertura narrativa atrapante y alta densidad emocional para retención en Reels y Shorts.',
          structureMode: 'continuous',
          startSec: st,
          endSec: en,
          hookBannerText: firstWords.toUpperCase(),
          socialCaption: `${startSeg.text} — Una historia real que marcó a toda una generación.`,
          hashtags: '#HistoriaUniversal #DatosCuriosos #CulturaGeneral #DocumentalHistorico #ViajeEnElTiempo',
        });
      }
      const built = buildViralClipsFromList(list, 'local');
      // Clips already posted stay first, as they are
      const keptPublished = sourceMode === 'doc' ? viralClips.filter((c) => c.published) : [];
      setViralClips([...keptPublished, ...built]);
      if (built[0]) {
        setSelectedClipId(built[0].id);
        setPlayheadSec(built[0].startSec);
      }
    } catch (err: any) {
      alert('Error al generar clips virales: ' + (err?.message || 'Error desconocido'));
    } finally {
      setIsAnalyzingViral(false);
    }
  };


  // Compute current active word chunk for the live 9:16 preview player
  // The preview plays exactly what gets exported (src/utils/viralClipCuts.ts, same as the render): the clip's
  // pieces one after another, cut between whole words. captionSec is the CLIP time (0 = first frame of the
  // exported Reel); partRef says which piece of the source video is playing.
  // A clip in the documentary's other language: its pieces follow that track's sentences (src/utils/viralLang.ts,
  // the Mac moves them the same way when it saves the clip)
  const selectedClipLang: ViralLang = viralLangOf(selectedClip?.lang);
  const selectedClipOtherLang = sourceMode === 'doc' && selectedClipLang !== docLanguage;
  const clipTapHereText =
    selectedClipLang === 'en' ? VIRAL_TAP_HERE_TEXTS_EN[tapHereIdx % VIRAL_TAP_HERE_TEXTS_EN.length] || VIRAL_TAP_HERE_TEXTS_EN[0] : tapHereText;
  const langTranscriptReady =
    !!langTranscript &&
    langTranscript.docId === selectedDocId &&
    langTranscript.lang === selectedClipLang &&
    langTranscript.segments.length > 0;
  const selectedClipTimes = useMemo(() => {
    if (!selectedClip) return null;
    if (selectedClipOtherLang && langTranscriptReady && langTranscript) {
      return adaptViralClipTimesToLang(selectedClip, langTranscript.segments);
    }
    return { startSec: selectedClip.startSec, endSec: selectedClip.endSec, segments: selectedClip.segments };
  }, [selectedClip?.id, selectedClip?.startSec, selectedClip?.endSec, selectedClip?.segments, selectedClipOtherLang, langTranscriptReady, langTranscript]);
  const clipCuts = useMemo(
    () =>
      selectedClip && selectedClipTimes
        ? computeViralClipCuts({
            startSec: selectedClipTimes.startSec,
            endSec: selectedClipTimes.endSec,
            segments: selectedClipTimes.segments,
            words: selectedClip.words || [],
            tightenPauses: selectedClip.wordsSource === 'real',
          })
        : null,
    [selectedClip?.id, selectedClipTimes, selectedClip?.words, selectedClip?.wordsSource]
  );
  // Seconds the clip on screen lasts as it is played (pauses taken out, the documentary's clip speed, its language)
  const selectedClipPlayedSec = clipCuts ? clipCuts.parts.reduce((acc, p) => acc + p.dur, 0) / (clipSpeed > 0 ? clipSpeed : 1) : 0;
  // Viral clips last more than one minute (TikTok only pays from one minute; user rule 12/09/2026): an unpublished
  // clip that plays shorter (its pauses taken out, the clip speed, the English track is shorter than the Spanish
  // voice) takes the whole sentences after it (or before it) until it lasts 62 s in its own language. Only with
  // real word times; a published clip is never changed.
  const lengthenedClipRef = useRef<string>('');
  useEffect(() => {
    if (sourceMode !== 'doc' || !selectedClip || selectedClip.published) return;
    if (isLoadingSource || transcriptEstimated || transcriptSegments.length === 0) return;
    const track = selectedClipOtherLang ? (langTranscriptReady && langTranscript?.aligned ? langTranscript.segments : null) : null;
    if (selectedClipOtherLang && !track) return;
    const key = `${selectedClip.id}|${selectedClipLang}|${selectedClip.startSec}|${selectedClip.endSec}|${clipSpeed}`;
    if (lengthenedClipRef.current === key) return;
    lengthenedClipRef.current = key;
    const longer = lengthenViralClipToMin(
      { startSec: selectedClip.startSec, endSec: selectedClip.endSec, segments: selectedClip.segments },
      { docSentences: transcriptSegments, playedOn: track, speed: clipSpeed, isForbidden: isViralForbiddenLine }
    );
    if (!longer) return;
    const id = selectedClip.id;
    lengthenedClipRef.current = `${id}|${selectedClipLang}|${longer.times.startSec}|${longer.times.endSec}|${clipSpeed}`;
    setViralClips((prev) =>
      prev.map((c) => {
        if (c.id !== id) return c;
        const u = { ...c, startSec: longer.times.startSec, endSec: longer.times.endSec, segments: longer.times.segments };
        u.durationSec = Number(Math.max(3, viralSegmentsDurationSec(normalizeViralSegments(u))).toFixed(1));
        return u;
      })
    );
    setActionToast(
      longer.reached
        ? `⏱️ Clip alargado a ${Math.round(longer.playedSec)} s con frases enteras del documental: TikTok solo paga a partir de 1 minuto.`
        : `⚠️ El clip solo llega a ${Math.round(longer.playedSec)} s: no hay más frases que añadir.`
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    sourceMode,
    selectedClip?.id,
    selectedClip?.published,
    selectedClip?.startSec,
    selectedClip?.endSec,
    selectedClip?.segments,
    selectedClipLang,
    selectedClipOtherLang,
    langTranscriptReady,
    langTranscript,
    transcriptSegments,
    transcriptEstimated,
    isLoadingSource,
    clipSpeed,
  ]);

  // The clip's pieces on the documentary's timeline: what its 9:16 stretch has to hold
  const clipPartsKey = useMemo(
    () =>
      sourceMode === 'doc' && selectedDocId && clipCuts && clipCuts.parts.length > 0
        ? `${selectedDocId}|${clipCuts.parts.map((p) => `${p.srcStart.toFixed(2)}-${(p.srcStart + p.dur).toFixed(2)}`).join(',')}${
            selectedClipLang === 'es' ? '' : `|${selectedClipLang}`
          }`
        : '',
    [sourceMode, selectedDocId, clipCuts, selectedClipLang]
  );
  // The stretch in use by the player. A new one is taken up only while the player is stopped: a preview that
  // is playing is never cut short because its 9:16 picture just got ready.
  const [activeStretch, setActiveStretch] = useState<ViralClipStretch | null>(null);
  useEffect(() => {
    if (!isPlaying) setActiveStretch(viralMaster);
  }, [viralMaster, isPlaying]);
  // It serves the clip on screen when it was made for these very pieces, or when it already holds them (the
  // times were nudged inside what it has: no new render, no change of picture)
  const stretchHoldsClip = useMemo(() => {
    if (!activeStretch?.exists || !activeStretch.path || !clipCuts || !clipPartsKey) return false;
    if (activeStretch.forKey === clipPartsKey) return true;
    if (!String(activeStretch.forKey || '').startsWith(`${selectedDocId}|`)) return false;
    // (a stretch carries one language's voice)
    if (String(activeStretch.forKey || '').endsWith('|en') !== (selectedClipLang === 'en')) return false;
    const ranges = activeStretch.ranges || [];
    return clipCuts.parts.every((p) =>
      ranges.some((r) => r.start <= p.srcStart + 0.05 && r.end >= p.srcStart + p.dur - 0.05)
    );
  }, [activeStretch, clipCuts, clipPartsKey, selectedDocId]);

  // Light 720p preview of the final video (the 8K original stutters in the browser). The player switches to
  // it as soon as it is ready; renders keep using the original file.
  const [previewProxyUrl, setPreviewProxyUrl] = useState<string>('');
  const [previewProxyPct, setPreviewProxyPct] = useState<number | null>(null);
  // A documentary clip plays its own 9:16 stretch as soon as it is ready; until then, the final 16:9 video
  const useMasterSource = sourceMode === 'doc' && stretchHoldsClip;
  const previewSourcePath = sourceLocalPath;
  useEffect(() => {
    setPreviewProxyUrl('');
    setPreviewProxyPct(null);
    // (a stretch is light already: it plays as it is)
    if (!previewSourcePath || useMasterSource || cloudOnlyMaster) return;
    let cancelled = false;
    let timer: number | null = null;
    const poll = async () => {
      try {
        const resp = await fetch(viralApi('/api/viral-clips/preview-proxy'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filePath: previewSourcePath }),
        });
        const data = resp.ok ? await resp.json() : null;
        if (cancelled || !data?.ok) return;
        if (data.ready) {
          if (data.url) setPreviewProxyUrl(String(data.url));
          setPreviewProxyPct(null);
          return;
        }
        if (data.failed || data.cloudOnly) {
          setPreviewProxyPct(null);
          return;
        }
        setPreviewProxyPct(Number(data.progressPct) || 0);
        timer = window.setTimeout(poll, 5000);
      } catch {
        if (!cancelled) timer = window.setTimeout(poll, 8000);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [previewSourcePath, useMasterSource, cloudOnlyMaster]);
  // (a clip over a 16:9 title card waits for its joined file: neither the stretch nor the 16:9 video hides the card)
  const titleCardWait = !!(viralMaster && viralMaster.forKey === clipPartsKey && viralMaster.titleCardWait);
  const playerVideoUrl = titleCardWait
    ? ''
    : useMasterSource
    ? String(activeStretch?.url || '')
    : previewProxyUrl || sourceVideoUrl;

  // Ask the Mac for the 9:16 stretch of the clip on screen, and keep asking while it is being made (that is what
  // keeps it wanted: a clip nobody looks at any more is not rendered). Once ready, a slow check notices when the
  // editor changed one of its scenes. Starts a moment after the last change, so dragging the times asks once.
  const clipPartsRef = useRef<Array<{ start: number; end: number }>>([]);
  clipPartsRef.current = clipCuts ? clipCuts.parts.map((p) => ({ start: p.srcStart, end: p.srcStart + p.dur })) : [];
  // Since 12/09/2026 the Mac makes a clip's 9:16 picture only when the user presses «Crear vista previa 9:16»
  // (choosing a documentary or a clip no longer starts any render). The clips asked for in this page:
  const askedStretchKeysRef = useRef<Set<string>>(new Set());
  const [stretchAskTick, setStretchAskTick] = useState(0);
  const askStretchForClip = () => {
    if (!clipPartsKey) return;
    askedStretchKeysRef.current.add(clipPartsKey);
    setStretchAskTick((n) => n + 1);
  };
  // «🔄 Regenerar vista previa» (12/14/2026): the Mac throws this clip's 9:16 preview away and makes it again from
  // the editor as it is now; the old one stops playing at once
  const [regeneratingPreview, setRegeneratingPreview] = useState(false);
  const regeneratePreviewForClip = async () => {
    if (!clipPartsKey || regeneratingPreview) return;
    setRegeneratingPreview(true);
    try {
      videoRef.current?.pause();
      const r = await fetch(viralApi('/api/viral-clips/regenerate-preview'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          docId: selectedDocId,
          parts: clipPartsRef.current,
          lang: clipPartsKey.endsWith('|en') ? 'en' : 'es',
          tight: audioLeadDevice,
        }),
      });
      const data = await r.json().catch(() => null);
      if (!r.ok || !data?.ok) {
        alert(`No se pudo regenerar la vista previa: ${data?.error || `error ${r.status}`}`);
        return;
      }
      setViralMaster(null);
      setActiveStretch(null);
      askStretchForClip();
    } catch (e: any) {
      alert(`No se pudo regenerar la vista previa: ${e?.message || 'la Mac no contestó'}`);
    } finally {
      setRegeneratingPreview(false);
    }
  };
  useEffect(() => {
    if (!clipPartsKey) return;
    const docId = selectedDocId;
    let cancelled = false;
    let timer: number | null = null;
    const poll = async () => {
      let nextMs = 8000;
      try {
        const r = await fetch(viralApi('/api/viral-clips/clip-source'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({
            docId,
            parts: clipPartsRef.current,
            ask: askedStretchKeysRef.current.has(clipPartsKey),
            // The voice of the clip's language (the documentary's other language: Etapa 11's track)
            lang: clipPartsKey.endsWith('|en') ? 'en' : 'es',
            // An iPhone gets the clip's pieces joined in one file: every jump over a pause made its video reload
            // through the tunnel and freeze for a moment (Reel 72, 12/09/2026)
            tight: audioLeadDevice,
          }),
        });
        const data = r.ok ? await r.json() : null;
        if (!cancelled && data?.ok && data.source) {
          const next: ViralClipStretch = { ...data.source, forKey: clipPartsKey };
          setViralMaster((prev) =>
            prev &&
            prev.forKey === next.forKey &&
            prev.builtAt === next.builtAt &&
            prev.state === next.state &&
            prev.progressPct === next.progressPct &&
            prev.waiting === next.waiting &&
            prev.waitingFor === next.waitingFor &&
            prev.downloading === next.downloading &&
            prev.besideExport === next.besideExport &&
            prev.lastError === next.lastError &&
            prev.joined === next.joined &&
            prev.cutPending === next.cutPending &&
            prev.titleCardWait === next.titleCardWait
              ? prev
              : next
          );
          nextMs =
            next.state === 'ready'
              ? next.cutPending
                ? 5000
                : 30000
              : next.state === 'building'
              ? 4000
              : next.state === 'idle'
              ? 20000
              : 15000;
        } else if (!cancelled && !data) {
          // The Mac did not answer (it slept and woke up under a new address while this page was open)
          void viralLookForMac();
        }
      } catch {
        if (!cancelled) void viralLookForMac();
      }
      if (!cancelled) timer = window.setTimeout(poll, nextMs);
    };
    timer = window.setTimeout(poll, 800);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [clipPartsKey, stretchAskTick]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const lr = await fetch(
          viralApi(`/api/viral-clips/look-916?docId=${encodeURIComponent(sourceMode === 'doc' ? selectedDocId : '')}`)
        );
        const look = lr.ok ? await lr.json() : null;
        if (!cancelled && look?.ok) {
          setLook916(look);
          // Captions sit where the documentary's 9:16 captions sit (their bottom edge)
          setCaptionYPercent(Math.round(100 - Number(look.captionBottomPct || 25)));
        }
      } catch {}
      try {
        if (!officialLogoDataUrl) {
          let g: any = null;
          try {
            const vr = await fetch(viralApi('/api/viral-clips/logo'));
            g = vr.ok ? await vr.json() : null;
          } catch {}
          if (!g?.logoDataUrl) {
            const gr = await fetch(viralApi('/api/assets/official-logo'));
            g = gr.ok ? await gr.json() : null;
          }
          if (!cancelled && g?.logoDataUrl) setOfficialLogoDataUrl(String(g.logoDataUrl));
        }
      } catch {}
    })();
    return () => {
      cancelled = true;
    };
  }, [sourceMode, selectedDocId, macBackTick]);
  useEffect(() => {
    const el = previewFrameRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setPreviewFrameH(el.clientHeight || 551));
    ro.observe(el);
    return () => ro.disconnect();
  });

  // Constrain playback to [selectedClip.startSec, selectedClip.endSec]
  const handleTimeUpdate = () => {
    const vid = videoRef.current;
    if (!vid || !selectedClip) return;
    if (applyClipCutsAt(vid)) return;
    updateHoldCanvas(vid);
    setPlayheadSec(playerTime(vid));
  };

  // The player plays at the documentary's clip speed, voice at its own pitch, as the export sounds. A browser
  // can go back to normal speed when the video loads again (Safari), so it is set again on load and on play.
  const clipSpeedRef = useRef<number>(clipSpeed);
  clipSpeedRef.current = clipSpeed;
  const applyPlayerSpeed = (vid: HTMLVideoElement | null) => {
    if (!vid) return;
    const s = clipSpeedRef.current;
    try {
      (vid as HTMLVideoElement & { preservesPitch?: boolean }).preservesPitch = true;
      if (vid.defaultPlaybackRate !== s) vid.defaultPlaybackRate = s;
      if (vid.playbackRate !== s) vid.playbackRate = s;
    } catch {}
  };
  useEffect(() => {
    applyPlayerSpeed(videoRef.current);
  }, [clipSpeed]);
  /** Changes the speed of all the documentary's clips: at once in the player, and saved on the Mac */
  const setClipSpeedForDoc = (speed: number) => {
    const docId = selectedDocId;
    if (sourceMode !== 'doc' || !docId) return;
    const next = normalizeViralClipSpeed(speed);
    setDocClipSpeed(next);
    fetch(viralApi('/api/viral-clips/clip-speed'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ docId, speed: next }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d?.ok) setActionToast('⚠️ No se pudo guardar la velocidad en la Mac. Vuelve a elegirla cuando la Mac responda.');
      })
      .catch(() => setActionToast('⚠️ No se pudo guardar la velocidad en la Mac. Vuelve a elegirla cuando la Mac responda.'));
  };

  const togglePlayClip = () => {
    const vid = videoRef.current;
    if (!vid || !selectedClip) return;
    if (vid.paused) {
      if (clipCuts && toClipTime(vid.currentTime) >= clipCuts.totalDurSec - 0.3) seekClipTime(0);
      vid.play().catch(() => {});
      setIsPlaying(true);
    } else {
      vid.pause();
      setIsPlaying(false);
    }
  };

  // The clip's language (12/09/2026): its own text fields always hold that language's texts; both are kept in
  // textsByLang and swapped here. Its voice, words and 9:16 stretch follow on their own.
  const switchClipLang = (l: ViralLang) => {
    if (!selectedClip) return;
    const cur = viralLangOf(selectedClip.lang);
    if (l === cur) return;
    const store: Partial<Record<ViralLang, ViralClipLangTexts>> = { ...(selectedClip.textsByLang || {}) };
    const curTexts: ViralClipLangTexts = {};
    for (const k of VIRAL_CLIP_LANG_TEXT_KEYS) {
      const v = String((selectedClip as any)[k] || '').trim();
      if (v) curTexts[k] = v;
    }
    store[cur] = curTexts;
    const nextTexts = store[l];
    updateSelectedClip({ lang: l, textsByLang: store, ...(nextTexts || {}) });
  };
  // English by default also for the clips made before 12/10/2026 (12/12/2026, the user's rule): a clip whose
  // language was never chosen takes its English texts when it is opened. A published clip is never changed, and
  // one with no English texts stays as it is; Spanish chosen by hand is kept (it is then written in the clip).
  const defaultedLangRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (sourceMode !== 'doc' || !selectedClip || selectedClip.published || selectedClip.lang) return;
    const en = selectedClip.textsByLang?.en;
    if (!en || !(en.title || en.hookBannerText)) return;
    if (defaultedLangRef.current.has(selectedClip.id)) return;
    defaultedLangRef.current.add(selectedClip.id);
    switchClipLang('en');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceMode, selectedClip?.id, selectedClip?.lang, selectedClip?.published]);
  // Etapa 11 makes the other language's voice when it is missing (translation with Gemini Web and the recording:
  // it can take a while); what it is doing, read from it while it works
  const [langTrackJob, setLangTrackJob] = useState<{ docId: string; lang: ViralLang; text: string; error: string } | null>(null);
  const startLangTrack = async (lang: ViralLang) => {
    const docId = selectedDocId;
    if (!docId) return;
    setLangTrackJob({ docId, lang, text: 'Pidiendo a la Etapa 11 que cree la voz…', error: '' });
    try {
      const r = await fetch(viralApi('/api/lang-versions/start'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, lang, kind: 'voice' }),
      });
      const data = r.ok ? await r.json() : await r.json().catch(() => null);
      if (!data?.ok) throw new Error(data?.error || 'la Mac no respondió');
      setLangTrackJob({ docId, lang, text: 'La Etapa 11 está creando la voz (traduce con Gemini y graba; puede tardar un rato).', error: '' });
      setLangTranscriptTick((n) => n + 1);
    } catch (e: any) {
      setLangTrackJob({ docId, lang, text: '', error: String(e?.message || e) });
    }
  };
  useEffect(() => {
    const job = langTrackJob;
    if (!job || job.error || job.docId !== selectedDocId) return;
    // Done: the track is there
    if (langTranscript && langTranscript.docId === job.docId && langTranscript.lang === job.lang && !langTranscript.missing && !langTranscript.loading) {
      setLangTrackJob(null);
      return;
    }
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const r = await fetch(viralApi(`/api/lang-versions?docId=${encodeURIComponent(job.docId)}`), { cache: 'no-store' });
        const data = r.ok ? await r.json() : null;
        const entry = (data?.languages || []).find((x: any) => x?.code === job.lang);
        const vj = entry?.jobs?.voice;
        if (cancelled || !vj) return;
        const err = String(vj.error || '');
        const step = String(vj.step || vj.stepLabel || vj.message || '');
        const pct = Number(vj.total) > 0 ? (100 * Number(vj.done || 0)) / Number(vj.total) : NaN;
        setLangTrackJob((prev) =>
          prev && prev.docId === job.docId && prev.lang === job.lang
            ? {
                ...prev,
                error: vj.status === 'error' ? err || 'falló' : '',
                text: vj.status === 'done' ? 'Voz creada: preparando los clips…' : `La Etapa 11 está creando la voz${step ? `: ${step}` : ''}${Number.isFinite(pct) && pct > 0 ? ` (${Math.round(pct)}%)` : ''}`,
              }
            : prev
        );
        if (vj.status === 'done') setLangTranscriptTick((n) => n + 1);
      } catch {}
    }, 15000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [langTrackJob?.docId, langTrackJob?.lang, langTrackJob?.error, langTranscript, selectedDocId]);
  const updateSelectedClip = (patch: Partial<ViralClipSuggestion>) => {
    if (!selectedClip) return;
    setViralClips((prev) =>
      prev.map((c) => {
        if (c.id !== selectedClip.id) return c;
        const updated = { ...c, ...patch };
        updated.durationSec = Number(Math.max(3, viralSegmentsDurationSec(normalizeViralSegments(updated))).toFixed(1));
        return updated;
      })
    );
  };

  // The documentary's final video (06_Video_Final) already has 16:9 subtitles burned in at the bottom;
  // the render cuts that strip away, and the preview does the same.
  const hasBurnedDocCaptions = /[\\/]06_Video_Final[\\/]/i.test(String(sourceLocalPath || ''));

  // The player's pieces: the clip's 9:16 stretch holds only its own scenes, so a timeline second moves back by
  // everything the file leaves out before it (captions keep using clipCuts, on the documentary's timeline like
  // the words)
  const playCuts = useMemo(() => {
    if (!clipCuts || !useMasterSource) return clipCuts;
    const skip = activeStretch?.skipRanges916 || [];
    return {
      ...clipCuts,
      parts: clipCuts.parts.map((p) => {
        const srcStart = timelineToMasterTime(p.srcStart, skip);
        return { ...p, srcStart, srcEnd: srcStart + p.dur };
      }),
    };
  }, [clipCuts, useMasterSource, activeStretch?.builtAt]);
  // The clip's own 9:16 file opens already at the clip's first second ("#t=" in its address): a phone that
  // drops the first jump still starts in the right place. Fixed per clip and file, so nudging the times does
  // not load the video again.
  const playStartRef = useRef<number>(0);
  playStartRef.current = playCuts?.parts[0]?.srcStart || 0;
  const playerVideoSrc = useMemo(() => {
    const base = viralMedia(playerVideoUrl);
    const start = playStartRef.current;
    return base && useMasterSource && start > 0.5 ? `${base}#t=${start.toFixed(2)}` : base;
  }, [playerVideoUrl, useMasterSource, selectedClip?.id, macAddressTick]);
  const partRef = useRef<number>(0);
  // Where the player should be (seconds of the source video). An iPhone can drop a jump (before the video has
  // data, and at other moments) and keep playing from where it was: the captions stayed on the first line,
  // the title never changed and a new clip went on from the previous one's place. Every jump is therefore
  // kept as "pending" until the video is really there; applyClipCutsAt asks again meanwhile.
  const wantedSourceRef = useRef<number>(0);
  const pendingSeekRef = useRef<number | null>(null);
  const seekRetriesRef = useRef<number>(0);
  const seekGaveUpRef = useRef<boolean>(false);
  const lastSeekFixAtRef = useRef<number>(0);
  // On an iPhone the video's own clock falls behind the sound after playback starts and after every jump: it
  // reports about a second and a third less than what is being heard (measured 2026-12-01: in the last piece
  // of a clip, 1.2 to 1.45 s more real time went by than the clock advanced, three times out of three, with
  // the video saying all along that it had data). The player stopped at the right second of the clock, and
  // the voice had already gone on into the next sentence. So on those devices the place of the sound is also
  // counted with real time since the last moment the clock was known to be right (playback started, or a
  // jump landed), and whichever is further ahead decides where pieces end and which caption shows. A real
  // wait for data (the video says so) stops that count. A quarter of a second of the difference is not
  // believed: the sound may take that long to start.
  // (`huellas_viral_audio_lead` in this browser's storage forces it 'on' or 'off', for tests.)
  const audioLeadDevice = useMemo(() => {
    if (typeof navigator === 'undefined') return false;
    try {
      const forced = localStorage.getItem('huellas_viral_audio_lead');
      if (forced === 'on' || forced === 'off') return forced === 'on';
    } catch {}
    return (
      /iPhone|iPad|iPod/.test(navigator.userAgent) ||
      (/Macintosh/.test(navigator.userAgent) && (navigator.maxTouchPoints || 0) > 1)
    );
  }, []);
  const clockAnchorRef = useRef<{ ct: number; wall: number } | null>(null);
  const clockLeadRef = useRef<number>(0);
  const anchorPlayerClock = (vid: HTMLVideoElement | null) => {
    clockLeadRef.current = 0;
    clockAnchorRef.current =
      audioLeadDevice && vid && !vid.paused ? { ct: vid.currentTime, wall: performance.now() } : null;
  };
  /** Where the sound is (seconds of the source video): the video's clock, or further ahead on an iPhone */
  const playerTime = (vid: HTMLVideoElement): number => {
    const ct = vid.currentTime;
    const anchor = clockAnchorRef.current;
    if (!anchor || vid.paused || vid.seeking || vid.readyState < 3 || pendingSeekRef.current !== null) return ct;
    const lead = anchor.ct + ((performance.now() - anchor.wall) / 1000) * (vid.playbackRate || 1) - ct;
    // Too far apart to be that delay: the video really stopped for a while. Count again from here.
    if (lead > 2.5 || lead < -0.5) {
      clockAnchorRef.current = { ct, wall: performance.now() };
      clockLeadRef.current = 0;
      return ct;
    }
    clockLeadRef.current = Math.max(0, lead - 0.25);
    return ct + clockLeadRef.current;
  };
  const requestVideoSeek = (vid: HTMLVideoElement, sourceSec: number) => {
    clockAnchorRef.current = null;
    clockLeadRef.current = 0;
    wantedSourceRef.current = sourceSec;
    pendingSeekRef.current = sourceSec;
    seekRetriesRef.current = 0;
    seekGaveUpRef.current = false;
    lastSeekFixAtRef.current = performance.now();
    // An iPhone that has not loaded any of the video yet (it loads nothing until «Reproducir» when it is saving
    // battery or data) is left alone (12/11/2026, Reel 65 clip 1): a jump asked for then, even of a hundredth of
    // a second, broke Safari's player for good — the sound played on with the video's clock at 0 (frozen title
    // and captions) and no later jump ever landed (WebKit bug 261512). The jump stays pending and
    // applyClipCutsAt makes it once the video has data.
    if (audioLeadDevice && vid.readyState < 2) return;
    try {
      vid.currentTime = sourceSec;
    } catch {}
  };
  // The broken player described above, should it still happen: playing with data and its clock not moving for
  // 2.5 s. The video is loaded again, once per file, and goes on playing from where the clip was.
  const stuckWatchRef = useRef<{ ct: number; wall: number } | null>(null);
  const stuckReloadedSrcRef = useRef<string>('');
  const resumeAfterReloadRef = useRef<boolean>(false);
  const watchStuckClock = (vid: HTMLVideoElement) => {
    if (vid.paused || vid.ended || vid.seeking || vid.readyState < 3 || pendingSeekRef.current !== null) {
      stuckWatchRef.current = null;
      return;
    }
    const now = performance.now();
    const w = stuckWatchRef.current;
    if (!w || Math.abs(vid.currentTime - w.ct) > 0.001) {
      stuckWatchRef.current = { ct: vid.currentTime, wall: now };
      return;
    }
    if (now - w.wall < 2500) return;
    stuckWatchRef.current = null;
    const src = String(vid.currentSrc || vid.src || '');
    if (!src || stuckReloadedSrcRef.current === src) return;
    stuckReloadedSrcRef.current = src;
    sendPlayerDiagRef.current('stuck-reload', vid);
    resumeAfterReloadRef.current = true;
    anchorPlayerClock(null);
    try {
      vid.load();
    } catch {}
  };
  const toClipTime = (sourceSec: number) => (playCuts ? viralSourceToClipTime(playCuts, sourceSec, partRef.current) : 0);
  /** Moves the player to a point of the exported clip (0 … total) */
  const seekClipTime = (clipSec: number) => {
    if (!playCuts) return;
    const ct = Math.max(0, Math.min(playCuts.totalDurSec, clipSec));
    const { partIndex, sourceSec } = viralClipTimeToSource(playCuts, ct);
    partRef.current = partIndex;
    wantedSourceRef.current = sourceSec;
    if (videoRef.current) requestVideoSeek(videoRef.current, sourceSec);
    setPlayheadSec(sourceSec);
    setCaptionSec(ct);
  };
  // A scene that would flash by for under a second at the end of a piece (see computeViralPieceHolds): the
  // export holds the previous picture over it, and so does this player — the last frame before that moment is
  // copied onto a canvas laid over the video, shown until the player is on the next piece.
  // (a joined preview made as the saved clip already cuts the picture once per scene: nothing to hold)
  const pieceHolds = useMemo(
    () =>
      clipCuts && useMasterSource && !activeStretch?.pictureRuns ? computeViralPieceHolds(clipCuts.parts, sceneCuts) : [],
    [clipCuts, useMasterSource, sceneCuts, activeStretch?.pictureRuns]
  );
  const pieceHoldsRef = useRef(pieceHolds);
  pieceHoldsRef.current = pieceHolds;
  const holdCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const holdCapturedPartRef = useRef<number>(-1);
  const holdShownRef = useRef<boolean>(false);
  const updateHoldCanvas = (vid: HTMLVideoElement) => {
    const canvas = holdCanvasRef.current;
    if (!canvas) return;
    const show = (on: boolean) => {
      if (holdShownRef.current === on) return;
      holdShownRef.current = on;
      canvas.style.visibility = on ? 'visible' : 'hidden';
    };
    // While the player jumps to the next piece the video still shows its last frame: the canvas stays as it is
    if (pendingSeekRef.current !== null || vid.seeking) return;
    const idx = Math.max(0, Math.min((playCuts?.parts.length || 1) - 1, partRef.current));
    const part = playCuts?.parts[idx];
    const tail = pieceHoldsRef.current[idx]?.tail || 0;
    if (!part || tail <= 0) {
      show(false);
      return;
    }
    // A little earlier than the export: the player's clock is not exact to the frame
    const from = part.dur - tail - 0.07;
    const off = vid.currentTime - part.srcStart;
    if (off >= from) {
      show(holdCapturedPartRef.current === idx);
      return;
    }
    show(false);
    if (off >= from - 0.5 && vid.readyState >= 2 && vid.videoWidth > 0) {
      try {
        const w = Math.min(720, vid.videoWidth);
        const h = Math.round((w * vid.videoHeight) / vid.videoWidth);
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        canvas.getContext('2d')?.drawImage(vid, 0, 0, w, h);
        holdCapturedPartRef.current = idx;
      } catch {}
    } else if (off < from - 0.5) {
      holdCapturedPartRef.current = -1;
    }
  };
  /** Jump to the next piece and end of clip, checked every frame while playing (exact cuts, no half words) */
  const applyClipCutsAt = (vid: HTMLVideoElement): boolean => {
    if (!playCuts || playCuts.parts.length === 0) return false;
    const idx = Math.max(0, Math.min(playCuts.parts.length - 1, partRef.current));
    const part = playCuts.parts[idx];
    // A video found well before its piece with no jump pending: ask for the jump again
    if (pendingSeekRef.current === null && !seekGaveUpRef.current && vid.currentTime < part.srcStart - 1.5) {
      const wanted = wantedSourceRef.current;
      pendingSeekRef.current = wanted >= part.srcStart && wanted < part.srcEnd ? wanted : part.srcStart;
      seekRetriesRef.current = 0;
    }
    const pending = pendingSeekRef.current;
    if (pending !== null) {
      const off = vid.currentTime - pending;
      if (off >= -1.5 && off <= 3) {
        // The video is there: the jump is done once it has a picture at that point
        if (!vid.seeking && vid.readyState >= 2) {
          pendingSeekRef.current = null;
          // The jump landed: the clock is right at this moment
          anchorPlayerClock(vid);
        }
      } else {
        // The jump was dropped: ask again, every 0.4 s at first and every 2 s after about 12 s. It is never
        // given up: over a slow link (iPhone through the tunnel) the video takes long to have data, and giving
        // up left it playing from the start of the file instead of from the clip.
        const now = performance.now();
        // (an iPhone only once the video has data: see requestVideoSeek)
        if (
          vid.readyState >= (audioLeadDevice ? 2 : 1) &&
          now - lastSeekFixAtRef.current > (seekRetriesRef.current > 30 ? 2000 : 400)
        ) {
          lastSeekFixAtRef.current = now;
          seekRetriesRef.current += 1;
          try {
            vid.currentTime = pending;
          } catch {}
        }
        return true;
      }
    }
    if (playerTime(vid) >= part.srcEnd - 0.01) {
      const next = playCuts.parts[idx + 1];
      if (next) {
        partRef.current = idx + 1;
        // The next piece comes right after this one in the file (the iPhone's joined preview): it plays on,
        // without a jump
        if (Math.abs(next.srcStart - part.srcEnd) < 0.12) {
          wantedSourceRef.current = next.srcStart;
          return false;
        }
        requestVideoSeek(vid, next.srcStart);
      } else {
        vid.pause();
        setIsPlaying(false);
        seekClipTime(0);
      }
      return true;
    }
    return false;
  };

  // What the player is doing on this device, told to the Mac (a phone cannot be inspected from there): a few
  // short lines per clip, when it loads, plays, jumps or fails, and once a second while it starts playing.
  const playerDiagCountRef = useRef<number>(0);
  const sendPlayerDiag = (ev: string, vid: HTMLVideoElement | null) => {
    try {
      if (!vid || playerDiagCountRef.current >= 70) return;
      playerDiagCountRef.current += 1;
      const src = String(vid.currentSrc || vid.src || '');
      const part = playCuts?.parts[Math.max(0, Math.min((playCuts?.parts.length || 1) - 1, partRef.current))];
      const range = (r: TimeRanges) => (r.length ? [Number(r.start(0).toFixed(2)), Number(r.end(r.length - 1).toFixed(2))] : []);
      void fetch(viralApi('/api/editor/voice-diagnostic'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive: true,
        body: JSON.stringify({
          tag: 'viral-player',
          ev,
          n: playerDiagCountRef.current,
          docId: selectedDocId,
          clip: selectedClip?.id,
          file: src.split('/').pop()?.split('?')[0].slice(-40),
          frag: src.split('#')[1] || '',
          ct: Number(vid.currentTime.toFixed(2)),
          dur: Number((vid.duration || 0).toFixed(2)),
          rs: vid.readyState,
          net: vid.networkState,
          seeking: vid.seeking,
          paused: vid.paused,
          seekable: range(vid.seekable),
          buffered: range(vid.buffered),
          err: vid.error ? `${vid.error.code}` : '',
          wanted: Number(wantedSourceRef.current.toFixed(2)),
          pending: pendingSeekRef.current,
          retries: seekRetriesRef.current,
          part: partRef.current,
          partStart: part ? Number(part.srcStart.toFixed(2)) : null,
          partEnd: part ? Number(part.srcEnd.toFixed(2)) : null,
          useMaster: useMasterSource,
          captionSec: Number(captionSec.toFixed(2)),
          lead: Number(clockLeadRef.current.toFixed(2)),
          rate: vid.playbackRate,
          built: typeof __BUILD_TIMESTAMP__ !== 'undefined' ? __BUILD_TIMESTAMP__ : '',
          ua: navigator.userAgent.slice(0, 120),
        }),
      }).catch(() => {});
    } catch {}
  };
  const sendPlayerDiagRef = useRef(sendPlayerDiag);
  sendPlayerDiagRef.current = sendPlayerDiag;
  useEffect(() => {
    playerDiagCountRef.current = 0;
  }, [selectedClip?.id]);
  useEffect(() => {
    if (!isPlaying) return;
    let ticks = 0;
    const timer = window.setInterval(() => {
      ticks += 1;
      if (ticks > 12) window.clearInterval(timer);
      else sendPlayerDiagRef.current('tick', videoRef.current);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isPlaying]);

  // Sync video player when the selected clip (or its cuts) changes: back to the first frame of the export
  useEffect(() => {
    if (selectedClip && videoRef.current) {
      videoRef.current.pause();
      setIsPlaying(false);
      holdCapturedPartRef.current = -1;
      seekClipTime(0);
    }
  }, [selectedClip?.id, playCuts]);
  // A paused video gives almost no events: check twice a second whether a jump is still pending
  const applyClipCutsRef = useRef(applyClipCutsAt);
  applyClipCutsRef.current = applyClipCutsAt;
  useEffect(() => {
    const timer = window.setInterval(() => {
      const vid = videoRef.current;
      if (vid && pendingSeekRef.current !== null) applyClipCutsRef.current(vid);
    }, 500);
    return () => window.clearInterval(timer);
  }, []);

  // Caption clock: 'timeupdate' only fires ~4 times a second, so captions changed up to 0.25 s late.
  // While playing, a frame loop reads the video time and re-renders only when it crosses a word start/end
  // (same precision as the 9:16 editor, without re-rendering the studio every frame).
  const [captionSec, setCaptionSec] = useState<number>(0);
  // Words on the exported clip's timeline, without punctuation (same as the render)
  // The same words as spoken, with their punctuation (it tells where a sentence ends)
  const clipRawLocalWords = useMemo(
    () => (clipCuts && selectedClip ? buildViralLocalWords(clipCuts, selectedClip.words || []) : []) as WordTimestamp[],
    [clipCuts, selectedClip?.words]
  );
  const clipLocalWords = useMemo(() => {
    if (!clipCuts || !selectedClip) return [] as WordTimestamp[];
    return buildViralLocalWords(clipCuts, selectedClip.words || [])
      .map((w) => ({ ...w, word: cleanViralCaptionWord(w.word) }))
      .filter((w) => w.word);
  }, [clipCuts, selectedClip?.words]);
  const captionBoundaries = useMemo(() => {
    const out: number[] = [8]; // the on-screen title disappears at 8 s
    // (a number is shown as its words, each with its own moment: see viralCaptionWords)
    for (const w of viralCaptionWords(clipRawLocalWords, selectedClipLang)) {
      out.push(w.start - 0.08, w.start, w.end, w.end + 0.15);
    }
    return out.sort((a, b) => a - b);
  }, [clipLocalWords, clipRawLocalWords, selectedClipLang]);
  useEffect(() => {
    setCaptionSec(toClipTime(playheadSec));
  }, [playheadSec]);
  useEffect(() => {
    if (!isPlaying) return;
    let raf = 0;
    let lastBucket = -2;
    const tick = () => {
      const vid = videoRef.current;
      if (vid) {
        updateHoldCanvas(vid);
        if (audioLeadDevice) watchStuckClock(vid);
        if (applyClipCutsAt(vid)) lastBucket = -2;
        const ct = toClipTime(playerTime(vid));
        // index of the last boundary already passed
        let lo = 0;
        let hi = captionBoundaries.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (captionBoundaries[mid] <= ct) lo = mid + 1;
          else hi = mid;
        }
        if (lo !== lastBucket) {
          lastBucket = lo;
          setCaptionSec(ct);
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, captionBoundaries, playCuts]);

  const activeCaptionChunk = useMemo(() => {
    if (!clipCuts || clipLocalWords.length === 0) return null;
    // Same lines as the export: up to 3 words, never across two sentences, a pause or a cut
    const chunks = buildViralCaptionChunks(clipRawLocalWords, {
      wordsPerLine: lookStyle?.captionAnimation === 'single' ? 1 : wordsPerLine,
      cutTimes: viralCutTimes(clipCuts),
      maxChars: viralCaptionMaxChars(fontSizeScale),
      lang: selectedClipLang,
    });
    // The line that already started wins (latest start <= time). The 0.08 s lead and 0.15 s tail only fill
    // silences: before, the previous line's tail covered the next one and short words ("de", "y", "la")
    // were never highlighted during playback.
    const t = captionSec;
    let idx = -1;
    for (let i = 0; i < chunks.length; i++) {
      if (chunks[i][0].start <= t) idx = i;
      else break;
    }
    let pick = -1;
    if (idx >= 0) {
      const c = chunks[idx];
      const cEnd = c[c.length - 1].end;
      const nx = chunks[idx + 1];
      if (t <= cEnd + 0.15 && !(nx && t > cEnd && t >= nx[0].start - 0.08)) pick = idx;
    }
    if (pick < 0 && chunks[idx + 1] && t >= chunks[idx + 1][0].start - 0.08) pick = idx + 1;
    if (pick >= 0) {
      const chunk = chunks[pick];
      let activeIdx = 0;
      for (let j = 0; j < chunk.length; j++) {
        if (t >= chunk[j].start) activeIdx = j;
      }
      return { chunk, activeIdx };
    }
    return null;
  }, [clipCuts, clipLocalWords, clipRawLocalWords, captionSec, wordsPerLine, lookStyle?.captionAnimation, fontSizeScale, selectedClipLang]);
  // The design's caption font (loaded from the Mac the first time it is needed)
  const captionFontDef = lookStyle ? viralFontById(lookStyle.captionFont) : null;
  useViralFontTick(captionFontDef);

  // Poster title in the preview: the same lines, moments and places as the render. A design's font can be
  // wider than the classic one, and then the title takes more lines.
  const titleWidthFactor = lookStyle ? viralFontById(lookStyle.titleFont).widthFactor : 1;
  const posterTitleLines = useMemo(
    () => (showHookBanner ? splitViralTitleLines(selectedClip?.hookBannerText || '', titleWidthFactor) : []),
    [showHookBanner, selectedClip?.hookBannerText, titleWidthFactor]
  );
  const previewFrameW = (previewFrameH * 9) / 16;
  const posterSmallLines = useMemo(
    () => buildViralSmallTitleLines(posterTitleLines, titleWidthFactor),
    [posterTitleLines, titleWidthFactor]
  );
  // Faces under the big title (found by the Mac in the clip's opening seconds): the title starts below them
  const [titleFaces, setTitleFaces] = useState<ViralFaceBox[]>([]);
  // The same while each YouTube notice is on screen (one list per notice, in order)
  const [noticeFaces, setNoticeFaces] = useState<ViralFaceBox[][]>([]);
  const noticeSpansForFaces = useMemo(
    () =>
      computeViralTitleTimeline(clipCuts ? clipCuts.totalDurSec : 0, {
        hasTitle: posterTitleLines.length > 0,
        showNotice: showYoutubeNotice,
        shrink: viralTitleShrinkSpec(lookStyle.titleShrink),
        speed: clipSpeed,
      }).notices,
    [clipCuts, posterTitleLines.length, showYoutubeNotice, lookStyle.titleShrink, clipSpeed]
  );
  const noticeSpansKey = noticeSpansForFaces.map((n) => `${n.startSec.toFixed(1)}-${n.endSec.toFixed(1)}`).join(',');
  // The clip's pieces as the viewer and the export play them: a clip in the documentary's other language follows
  // that track's sentences (selectedClipTimes), and the Mac's frames have to be read on those same pieces
  const frameClipTimes = selectedClipTimes || (selectedClip ? { startSec: selectedClip.startSec, endSec: selectedClip.endSec, segments: selectedClip.segments } : null);
  const titleFacesKey = selectedClip
    ? [
        selectedDocId,
        sourceLocalPath,
        selectedClip.id,
        frameClipTimes?.startSec,
        frameClipTimes?.endSec,
        JSON.stringify(frameClipTimes?.segments || []),
        selectedClipLang,
        selectedClip.reframeMode,
        selectedClip.focusX,
      ].join('|')
    : '';
  useEffect(() => {
    setTitleFaces([]);
    setNoticeFaces([]);
    if (!selectedClip) return;
    const wantsTitle = titleStyle === 'poster_gold' && showHookBanner;
    if (!wantsTitle && noticeSpansForFaces.length === 0) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      fetch(viralApi('/api/viral-clips/title-faces'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId: sourceMode === 'doc' ? selectedDocId : '',
          sourceVideoPath: sourceLocalPath,
          startSec: frameClipTimes?.startSec ?? selectedClip.startSec,
          endSec: frameClipTimes?.endSec ?? selectedClip.endSec,
          segments: frameClipTimes?.segments ?? selectedClip.segments,
          lang: selectedClipLang,
          words: selectedClip.words,
          tightenPauses: selectedClip.wordsSource === 'real',
          reframeMode: selectedClip.reframeMode,
          focusX: selectedClip.focusX,
          noticeSpans: noticeSpansForFaces,
        }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (cancelled || !d?.ok) return;
          if (Array.isArray(d.faces)) setTitleFaces(d.faces);
          if (Array.isArray(d.noticeFaces)) setNoticeFaces(d.noticeFaces);
        })
        .catch(() => {});
    }, 500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // stretchHoldsClip / macBackTick: asked again once the clip's own 9:16 stretch is ready on the Mac (before
    // that the Mac has no frames to read) and when the Mac comes back
  }, [titleFacesKey, titleStyle, showHookBanner, sourceMode, noticeSpansKey, stretchHoldsClip, macBackTick]);
  const posterNoticeFontPx = useViralPosterFontPx(
    VIRAL_NOTICE_LINES[selectedClipLang],
    previewFrameW,
    previewFrameH,
    VIRAL_TITLE_LOOK.noticeTextWFrac,
    VIRAL_TITLE_LOOK.noticeFontHFrac,
    lookStyle
  );
  // Frames offered as the clip's cover, with the one the page proposes
  const coverWanted = Boolean(selectedClip) && showCover && titleStyle === 'poster_gold' && showHookBanner;
  // The cover chosen by hand on the clip's current pieces: found again by its second of the documentary when the
  // pieces changed after the choice (shown on the nearest frame offered; gone from the clip = the page's own)
  const chosenCoverClipSec = useMemo((): number | undefined => {
    if (!selectedClip) return undefined;
    if (typeof selectedClip.coverDocSec !== 'number' || !clipCuts || clipCuts.parts.length === 0) return selectedClip.coverSec;
    const sec = viralSourceSecToClipSec(clipCuts, selectedClip.coverDocSec);
    if (sec === null) return undefined;
    const list = coverCandidates.candidates;
    if (list.length === 0) return sec;
    const nearest = list.reduce((b, c) => (Math.abs(c.clipSec - sec) < Math.abs(b.clipSec - sec) ? c : b), list[0]);
    const step = list.length > 1 ? Math.abs(list[1].clipSec - list[0].clipSec) : Infinity;
    return Math.abs(nearest.clipSec - sec) <= step / 2 + 0.01 ? nearest.clipSec : sec;
  }, [selectedClip?.coverSec, selectedClip?.coverDocSec, clipCuts, coverCandidates]);
  const coverTitleKey = posterTitleLines.join('|');
  useEffect(() => {
    setCoverCandidates({ candidates: [], bestClipSec: null });
    if (!selectedClip || !coverWanted || posterTitleLines.length === 0) return;
    let cancelled = false;
    setCoverLoading(true);
    // On the iPhone (GitHub Pages + tunnel) the first ask right after the page opens can fail on the connection;
    // without a new try the picker stayed on "se elegirá sola". Asked again a few times, further apart each time.
    let timer = 0;
    let attempt = 0;
    const MAX_ATTEMPTS = 5;
    const ask = () => {
      attempt += 1;
      const retry = () => {
        if (cancelled || attempt >= MAX_ATTEMPTS) return false;
        timer = window.setTimeout(ask, 2500 * attempt);
        return true;
      };
      fetch(viralApi('/api/viral-clips/cover-candidates'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId: sourceMode === 'doc' ? selectedDocId : '',
          sourceVideoPath: sourceLocalPath,
          startSec: frameClipTimes?.startSec ?? selectedClip.startSec,
          endSec: frameClipTimes?.endSec ?? selectedClip.endSec,
          segments: frameClipTimes?.segments ?? selectedClip.segments,
          lang: selectedClipLang,
          words: selectedClip.words,
          tightenPauses: selectedClip.wordsSource === 'real',
          reframeMode: selectedClip.reframeMode,
          focusX: selectedClip.focusX,
          hookBannerText: selectedClip.hookBannerText,
          docStyle: lookStyle,
        }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (cancelled) return;
          if (d?.ok && Array.isArray(d.candidates) && d.candidates.length > 0) {
            setCoverCandidates({
              candidates: d.candidates,
              bestClipSec: typeof d.bestClipSec === 'number' ? d.bestClipSec : null,
            });
            setCoverLoading(false);
            return;
          }
          if (!retry()) setCoverLoading(false);
        })
        .catch(() => {
          if (!cancelled && !retry()) setCoverLoading(false);
        });
    };
    timer = window.setTimeout(ask, 900);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      setCoverLoading(false);
    };
    // stretchHoldsClip / macBackTick: asked again once the clip's own 9:16 stretch is ready on the Mac (before
    // that the Mac has no frames to read) and when the Mac comes back
  }, [titleFacesKey, coverWanted, coverTitleKey, sourceMode, lookStyle?.titleFont, stretchHoldsClip, macBackTick]);
  const posterBigFontPx = useViralPosterFontPx(
    posterTitleLines,
    previewFrameW,
    previewFrameH,
    VIRAL_TITLE_LOOK.bigTextWFrac,
    VIRAL_TITLE_LOOK.bigFontHFrac,
    lookStyle
  );
  const posterSmallFontPxFit = useViralPosterFontPx(
    posterSmallLines,
    previewFrameW,
    previewFrameH,
    VIRAL_TITLE_LOOK.smallTextWFrac,
    VIRAL_TITLE_LOOK.bigFontHFrac * VIRAL_TITLE_LOOK.smallFontScale,
    lookStyle
  );
  // As in the render: the line that stays is never bigger than the opening title
  const posterSmallFontPx = lookStyle ? Math.min(posterSmallFontPxFit, posterBigFontPx) : posterSmallFontPxFit;
  const posterTitle = useMemo(() => {
    const timeline = computeViralTitleTimeline(clipCuts ? clipCuts.totalDurSec : 0, {
      hasTitle: posterTitleLines.length > 0,
      showNotice: showYoutubeNotice,
      shrink: viralTitleShrinkSpec(lookStyle.titleShrink),
      speed: clipSpeed,
    });
    const topPx = (previewFrameH * (look916?.hookBannerTopPct ?? 13.5)) / 100;
    // The notice sits under the small title (under the logo when the yellow banner is used instead)
    const smallTextH =
      titleStyle === 'poster_gold' && timeline.small
        ? viralPosterTextHeightPx(posterSmallLines.length, posterSmallFontPx, lookStyle)
        : 0;
    // The big title goes below a face it would cover, as in the render
    const bigTopPx =
      previewFrameH *
      computeViralBigTitleTopFrac({
        defaultTopFrac: topPx / Math.max(1, previewFrameH),
        textHeightFrac:
          viralPosterTextHeightPx(posterTitleLines.length, posterBigFontPx, lookStyle) / Math.max(1, previewFrameH),
        faces: titleFaces,
        maxBottomFrac: viralTitleMaxBottomFrac(captionYPercent),
      });
    const noticeTopPx = topPx + smallTextH + previewFrameH * VIRAL_TITLE_LOOK.noticeGapHFrac;
    // Each notice goes below a face it would cover while it is on screen, as in the render
    const noticeTopsPx = timeline.notices.map(
      (_span, i) =>
        previewFrameH *
        computeViralBigTitleTopFrac({
          defaultTopFrac: noticeTopPx / Math.max(1, previewFrameH),
          textHeightFrac: viralPosterTextHeightPx(1, posterNoticeFontPx, lookStyle) / Math.max(1, previewFrameH),
          faces: noticeFaces[i] || [],
          maxBottomFrac: viralTitleMaxBottomFrac(captionYPercent),
        })
    );
    return {
      lines: posterTitleLines,
      smallLines: posterSmallLines,
      timeline,
      frameW: previewFrameW,
      topPx,
      bigTopPx,
      noticeTopPx,
      noticeTopsPx,
    };
  }, [
    clipCuts,
    posterTitleLines,
    posterSmallLines,
    showYoutubeNotice,
    previewFrameH,
    previewFrameW,
    look916?.hookBannerTopPct,
    titleStyle,
    posterSmallFontPx,
    posterBigFontPx,
    posterNoticeFontPx,
    titleFaces,
    noticeFaces,
    captionYPercent,
    lookStyle,
    clipSpeed,
  ]);

  // ---- The documentary's graphics inside the clip (dates, names, stamps, theses, quotes) ----
  // The graphics made in the editor plus the ones kept only for the clips, read from the Mac (the exporter is
  // sent the same ones). With the Mac off, the documentary's own graphics still come with the documentary.
  // `credits`: the small credits of the real archive images, made by the Mac from the montage's times (always
  // shown, even with the graphics off; never saved)
  const [viralGraphicsCfg, setViralGraphicsCfg] = useState<{
    docId: string;
    off: boolean;
    list: DocGraphic[];
    credits: DocGraphic[];
    /** The graphics' texts in the other language (language → graphic id → fields) */
    textsByLang?: Partial<Record<ViralLang, ViralGraphicTextsById>>;
  }>({
    docId: '',
    off: false,
    list: [],
    credits: [],
  });
  // Changes when the documentary's graphics are edited in the editor (here or on another device)
  const selectedDocGraphicsSig = useMemo(() => {
    const doc = documentaries.find((d) => d.id === selectedDocId);
    const g = doc?.docGraphics;
    // ...and when a real archive image is put in, accepted or taken out (its credit comes with the graphics)
    const archive = usedArchiveImages(doc?.clips as any)
      .map((c) => `${c.clipNumber}=${archiveOnScreenCredit(c.archiveImage)}`)
      .join('|');
    return `${Array.isArray(g) ? `${g.length}:${JSON.stringify(g).length}` : ''}#${archive}`;
  }, [documentaries, selectedDocId]);
  useEffect(() => {
    if (sourceMode !== 'doc' || !selectedDocId) {
      setViralGraphicsCfg({ docId: '', off: false, list: [], credits: [] });
      return;
    }
    let cancelled = false;
    const fromDoc = sanitizeDocGraphics(documentaries.find((d) => d.id === selectedDocId)?.docGraphics);
    setViralGraphicsCfg((prev) =>
      prev.docId === selectedDocId ? prev : { docId: selectedDocId, off: false, list: fromDoc, credits: [] }
    );
    (async () => {
      try {
        const r = await fetch(viralApi(`/api/viral-clips/graphics?docId=${encodeURIComponent(selectedDocId)}`), {
          cache: 'no-store',
        });
        const data = r.ok ? await r.json() : null;
        if (cancelled || !data?.ok) return;
        setViralGraphicsCfg({
          docId: selectedDocId,
          off: Boolean(data.off),
          list: sanitizeDocGraphics([
            ...(Array.isArray(data.docGraphics) ? data.docGraphics : []),
            ...(Array.isArray(data.extra) ? data.extra : []),
          ]).filter((g) => g.kind !== 'source_credit'),
          credits: sanitizeDocGraphics(data.archiveCredits).filter((g) => g.kind === 'source_credit'),
          textsByLang: data.textsByLang && typeof data.textsByLang === 'object' ? data.textsByLang : {},
        });
      } catch {}
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceMode, selectedDocId, selectedDocGraphicsSig, macBackTick]);
  const setDocGraphicsOff = (off: boolean) => {
    const docId = selectedDocId;
    if (sourceMode !== 'doc' || !docId) return;
    setViralGraphicsCfg((prev) => (prev.docId === docId ? { ...prev, off } : prev));
    fetch(viralApi('/api/viral-clips/graphics'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ docId, off }),
    }).catch(() => {});
  };
  const graphicFontsReady = useDocGraphicFontsReady();
  // Each graphic's time follows the words it was made from, read from the final video's real subtitles (the
  // times saved with the documentary are used while only estimated subtitles are at hand)
  const graphicsLocalized = useMemo(() => {
    const none = { list: [] as DocGraphic[], missing: [] as DocGraphic[] };
    if (sourceMode !== 'doc' || viralGraphicsCfg.docId !== selectedDocId) return none;
    // With the documentary's graphics off only the archive credits are left
    const own = viralGraphicsCfg.off ? [] : viralGraphicsCfg.list;
    const anchored =
      own.length === 0 || transcriptEstimated || transcriptSegments.length === 0
        ? own
        : resolveSpokenAnchors(own, viralTranscriptAsCaptions(transcriptSegments));
    if (!selectedClipOtherLang || anchored.length === 0) return { list: anchored, missing: [] as DocGraphic[] };
    // A clip in the documentary's other language shows its graphics in that language (12/09/2026); the ones
    // without texts in it yet are left out. Each one then follows its words in that language's track
    const loc = localizeViralGraphics(anchored, viralGraphicsCfg.textsByLang?.[selectedClipLang], selectedClipLang);
    const track = langTranscriptReady && langTranscript?.aligned ? langTranscript.segments : null;
    const list = track && loc.graphics.length ? resolveSpokenAnchors(loc.graphics, viralTranscriptAsCaptions(track)) : loc.graphics;
    return { list, missing: loc.missing };
  }, [
    sourceMode,
    viralGraphicsCfg,
    selectedDocId,
    transcriptSegments,
    transcriptEstimated,
    selectedClipOtherLang,
    selectedClipLang,
    langTranscriptReady,
    langTranscript,
  ]);
  const timelineGraphics = useMemo(
    () =>
      sourceMode !== 'doc' || viralGraphicsCfg.docId !== selectedDocId
        ? ([] as DocGraphic[])
        : [...graphicsLocalized.list, ...viralGraphicsCfg.credits],
    [sourceMode, selectedDocId, graphicsLocalized, viralGraphicsCfg.docId, viralGraphicsCfg.credits]
  );
  // Which of them this clip shows, at which second of the clip and how far each is moved so that it sits
  // between the title and the captions (src/utils/viralGraphics.ts: the exporter places them the same way)
  // The documentary's own graphics design (colours + fonts; the editor's Gráficos tab changes it). A documentary
  // without one whose clips have their own design: inside the clips the graphics take the clips' design
  // (12/12/2026: Video 74's graphics did not match its title and captions)
  const viralGraphicsDesign = useMemo(
    () => viralClipsGraphicsDesign(docGraphicsDesignOf(documentaries.find((d) => d.id === selectedDocId) || null), sourceMode === 'doc' ? lookStyle : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [documentaries, selectedDocId, sourceMode, JSON.stringify(lookStyle)]
  );
  const clipGraphicsPlan = useMemo((): ViralGraphicsPlan => {
    const empty: ViralGraphicsPlan = { placed: [], skipped: [], captionHideSpans: [] };
    if (!clipCuts || !selectedClip || timelineGraphics.length === 0) return empty;
    const H = Math.max(1, previewFrameH);
    const total = clipCuts.totalDurSec;
    const topFrac = (look916?.hookBannerTopPct ?? 13.5) / 100;
    const topSpans: Array<{ startSec: number; endSec: number; bottomFrac: number }> = [];
    const tl = posterTitle.timeline;
    if (titleStyle === 'poster_gold' && tl.big) {
      topSpans.push({
        startSec: 0,
        endSec: tl.big.endSec + 0.45,
        bottomFrac: (posterTitle.bigTopPx + viralPosterTextHeightPx(posterTitle.lines.length, posterBigFontPx, lookStyle)) / H,
      });
      if (tl.small) {
        topSpans.push({
          startSec: tl.big.endSec,
          endSec: total,
          bottomFrac:
            (posterTitle.topPx + viralPosterTextHeightPx(posterTitle.smallLines.length, posterSmallFontPx, lookStyle)) / H,
        });
      }
    } else if (titleStyle === 'yellow_box' && showHookBanner && String(selectedClip.hookBannerText || '').trim()) {
      const lines = Math.max(1, Math.ceil(String(selectedClip.hookBannerText).trim().length / 18));
      topSpans.push({ startSec: 0, endSec: 8.2, bottomFrac: topFrac + 0.03 + 0.035 * lines });
    }
    const noticeH = viralPosterTextHeightPx(1, posterNoticeFontPx, lookStyle);
    tl.notices.forEach((sp, i) =>
      topSpans.push({
        startSec: sp.startSec,
        endSec: sp.endSec,
        bottomFrac: ((posterTitle.noticeTopsPx[i] ?? posterTitle.noticeTopPx) + noticeH) / H,
      })
    );
    const captionBottomFrac = Math.max(0.2, Math.min(0.95, captionYPercent / 100));
    return planViralClipGraphics({
      graphics: timelineGraphics,
      parts: clipCuts.parts,
      frame: {
        totalDurSec: total,
        topSpans,
        topFrac,
        // No graphic while the big title is on screen (12/18/2026)
        graphicsFromSec: titleStyle === 'poster_gold' && tl.big ? tl.big.endSec + 0.45 : 0,
        captionBottomFrac,
        captionTopFrac: captionBottomFrac - viralCaptionHeightFrac(look916?.captionEmOfHeight ?? 17 / 551, fontSizeScale),
      },
      measure: withDocGraphicsDesignMeasure(browserGraphicMeasure as any, viralGraphicsDesign),
      // The archive credits are never switched off (planViralClipGraphics keeps them)
      hiddenIds: selectedClip.graphicsOff ? timelineGraphics.map((g) => g.id) : selectedClip.hiddenGraphicIds,
    });
    // graphicFontsReady: measured again once the graphics' fonts have loaded
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    clipCuts,
    selectedClip?.id,
    selectedClip?.graphicsOff,
    selectedClip?.hiddenGraphicIds,
    selectedClip?.hookBannerText,
    viralGraphicsDesign,
    viralGraphicsCfg.off,
    timelineGraphics,
    previewFrameH,
    look916?.hookBannerTopPct,
    look916?.captionEmOfHeight,
    posterTitle,
    titleStyle,
    showHookBanner,
    posterBigFontPx,
    posterSmallFontPx,
    posterNoticeFontPx,
    lookStyle,
    captionYPercent,
    fontSizeScale,
    graphicFontsReady,
  ]);
  // While a source quote is on screen the captions leave it their place (the exporter does the same)
  const captionsHiddenByGraphic = clipGraphicsPlan.captionHideSpans.some(
    (sp) => captionSec >= sp.startSec && captionSec < sp.endSec
  );
  const graphicText = (g: DocGraphic): string =>
    g.kind === 'date_card'
      ? [g.line1, g.line2].filter(Boolean).join(' · ')
      : g.kind === 'quote_card'
      ? g.quote
      : g.kind === 'name_tag'
      ? [g.name, g.role].filter(Boolean).join(' — ')
      : g.kind === 'thesis_card'
      ? g.newText || g.oldText
      : g.kind === 'stamp' || g.kind === 'source_credit'
      ? g.text
      : g.kind === 'route_map'
      ? g.label || 'Ruta'
      : 'Círculo';

  // Exports ("Guardar Clip ##"): each click queues a render on the Mac; several can run at once (the Mac
  // encodes two at a time, the rest wait). The list under the button comes from the Mac, so it survives a
  // reload and is the same from the iPhone.
  type ViralRenderJobRow = {
    jobId: string;
    docId: string;
    clipId: string;
    clipNumber: number;
    title: string;
    status: 'waiting_master' | 'queued' | 'running' | 'done' | 'error' | 'cancelled';
    progressPct: number;
    elapsedSec: number;
    masterState?: string;
    masterDownloading?: number;
    masterProgressPct?: number;
    masterError?: string;
    finishedAt: number;
    fileName: string;
    publicServeUrl: string;
    savedInDocFolderPath: string;
    durationSec: number;
    error: string;
  };
  const [renderJobs, setRenderJobs] = useState<ViralRenderJobRow[]>([]);
  const renderJobsDocId = sourceMode === 'doc' ? selectedDocId : '';
  const seenFinishedJobsRef = useRef<Set<string>>(new Set());
  const firstJobsLoadRef = useRef<boolean>(true);
  const [renderJobsTick, setRenderJobsTick] = useState<number>(0);
  const hasActiveRenderJobs = renderJobs.some(
    (j) => j.status === 'queued' || j.status === 'running' || j.status === 'waiting_master'
  );
  useEffect(() => {
    firstJobsLoadRef.current = true;
    seenFinishedJobsRef.current = new Set();
    setRenderJobs([]);
  }, [renderJobsDocId]);
  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    const load = async () => {
      try {
        const r = await fetch(viralApi(`/api/viral-clips/render-jobs?docId=${encodeURIComponent(renderJobsDocId)}`), {
          cache: 'no-store',
        });
        const data = r.ok ? await r.json() : null;
        if (cancelled || !data?.ok || !Array.isArray(data.jobs)) return;
        const jobs: ViralRenderJobRow[] = data.jobs;
        setRenderJobs(jobs);
        // A cancelled export is not announced here: whoever cancelled it already saw it stop
        const justFinished = jobs.filter(
          (j) => (j.status === 'done' || j.status === 'error') && !seenFinishedJobsRef.current.has(j.jobId)
        );
        justFinished.forEach((j) => seenFinishedJobsRef.current.add(j.jobId));
        // On the first load only remember what was already finished (no toasts / downloads again)
        if (firstJobsLoadRef.current) {
          firstJobsLoadRef.current = false;
          const done = jobs.filter((j) => j.status === 'done' && j.clipId);
          if (done.length > 0) {
            setViralClips((prev) =>
              prev.map((c) => {
                const d = done.find((j) => j.clipId === c.id);
                return d && !c.renderedReelUrl ? { ...c, renderedReelUrl: d.publicServeUrl } : c;
              })
            );
          }
          return;
        }
        for (const j of justFinished) {
          if (j.status === 'done') {
            setViralClips((prev) =>
              prev.map((c) =>
                c.id === j.clipId
                  ? {
                      ...c,
                      renderedReelUrl: j.publicServeUrl,
                      savedDocFolderPath: j.savedInDocFolderPath || c.savedDocFolderPath,
                    }
                  : c
              )
            );
            // Without a documentary folder (uploaded MP4 / YouTube link) the file is downloaded on the Mac
            if (!j.savedInDocFolderPath && j.publicServeUrl && !isRemoteViralDevice) {
              const a = document.createElement('a');
              a.href = viralMedia(j.publicServeUrl);
              a.download = j.fileName || 'Reel_9x16.mp4';
              document.body.appendChild(a);
              a.click();
              a.remove();
            }
            setActionToast(`✅ Clip ${String(j.clipNumber).padStart(2, '0')} guardado: ${j.fileName}`);
          } else {
            setActionToast(`⚠️ El Clip ${String(j.clipNumber).padStart(2, '0')} no se pudo guardar.`);
          }
        }
      } catch {}
    };
    const loop = async () => {
      await load();
      if (!cancelled) timer = window.setTimeout(loop, hasActiveRenderJobs ? 3000 : 20000);
    };
    void loop();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [renderJobsDocId, hasActiveRenderJobs, renderJobsTick]);

  const handleRenderViralClip = async (clip: ViralClipSuggestion) => {
    // Never a clip of one minute or less (TikTok only pays from one minute; the clip on screen, as it is played)
    if (
      sourceMode === 'doc' &&
      clip.id === selectedClip?.id &&
      !clip.published &&
      selectedClipPlayedSec > 0 &&
      selectedClipPlayedSec < VIRAL_CLIP_SHORT_SEC - 0.5
    ) {
      alert(
        `Este clip dura ${Math.round(selectedClipPlayedSec)} s. Los Viral Clips tienen que durar más de 1 minuto (TikTok solo paga a partir de 1 minuto): alárgalo antes de guardarlo.`
      );
      return;
    }
    // A documentary clip comes straight from the editor's exporter (its own 9:16 stretch): no exported video needed
    if (!sourceLocalPath && !(sourceMode === 'doc' && renderJobsDocId)) {
      alert('Para guardar el clip, sube un archivo MP4 o usa un enlace de YouTube.');
      return;
    }
    const clipNumber = Math.max(1, viralClips.findIndex((c) => c.id === clip.id) + 1);
    try {
      const resp = await fetch(viralApi('/api/viral-clips/render'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceVideoPath: sourceLocalPath,
          docId: renderJobsDocId,
          clipId: clip.id,
          docRootFolder,
          clipTitle: clip.title,
          // Its place in the list (#1, #2…): the file is named Video_##_Viral_Clip_##_<title>
          clipNumber,
          startSec: clip.startSec,
          endSec: clip.endSec,
          segments: clip.segments,
          reframeMode: clip.reframeMode,
          focusX: clip.focusX,
          captionStyle: clip.captionStyle,
          wordsPerLine,
          fontSizeScale,
          captionYPercent,
          words: clip.words,
          tightenPauses: clip.wordsSource === 'real',
          hookBannerText: clip.hookBannerText,
          showHookBanner,
          titleStyle,
          showYoutubeNotice,
          showCover,
          // The documentary's design (absent: the classic look)
          docStyle: lookStyle,
          coverClipSec: typeof clip.coverSec === 'number' ? clip.coverSec : undefined,
          coverDocSec: typeof clip.coverDocSec === 'number' ? clip.coverDocSec : undefined,
          // The documentary's clip speed (picture and voice), as the player plays it
          speed: clipSpeed,
          // Captions switched off for this clip
          captionsOff: clip.captionsOff === true,
          // The clip's language: its voice (the documentary's other language: Etapa 11's track), words and notice
          lang: viralLangOf(clip.lang),
          // The documentary's graphics the viewer shows in this clip, on the documentary's timeline (the Mac
          // places them on the clip as the viewer does)
          graphics:
            clip.id === selectedClip?.id
              ? timelineGraphics.filter((g) => clipGraphicsPlan.placed.some((p) => p.graphic.id === g.id))
              : [],
          graphicsDy:
            clip.id === selectedClip?.id
              ? Object.fromEntries(clipGraphicsPlan.placed.map((p) => [p.graphic.id, p.dyFrac]))
              : {},
          // Seconds each one waits for the big title to leave
          graphicsLate:
            clip.id === selectedClip?.id
              ? Object.fromEntries(clipGraphicsPlan.placed.filter((p) => p.lateSec > 0).map((p) => [p.graphic.id, p.lateSec]))
              : {},
          // Background job in the Mac's queue (through the tunnel a request open more than 100 s is cut)
          async: true,
        }),
      });
      const started = await resp.json().catch(() => ({}));
      if (!resp.ok || !started.ok || !started.jobId) {
        throw new Error(started.error || 'No se pudo poner el clip en la cola.');
      }
      setActionToast(
        started.alreadyQueued
          ? `⏳ El Clip ${String(clipNumber).padStart(2, '0')} ya se está guardando.`
          : `⏳ Clip ${String(clipNumber).padStart(2, '0')} en la cola de exportación.`
      );
      setRenderJobsTick((t) => t + 1);
    } catch (err: any) {
      alert('Error al guardar el clip: ' + (err?.message || 'Error desconocido'));
    }
  };

  /** "Cancelar" on an export that is waiting or encoding: the Mac stops it and frees its place in the queue. */
  const [cancellingJobId, setCancellingJobId] = useState<string>('');
  const handleCancelViralRender = async (job: ViralRenderJobRow) => {
    const clipNo = String(job.clipNumber).padStart(2, '0');
    if (job.status === 'running' && !window.confirm(`¿Cancelar la exportación del Clip ${clipNo}? Va por el ${job.progressPct} %.`)) {
      return;
    }
    setCancellingJobId(job.jobId);
    try {
      const resp = await fetch(viralApi('/api/viral-clips/render-cancel'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) throw new Error(data.error || 'La Mac no respondió.');
      setActionToast(
        data.wasActive
          ? `⏹ Exportación del Clip ${clipNo} cancelada.`
          : `El Clip ${clipNo} ya había terminado: no había nada que cancelar.`
      );
    } catch (err: any) {
      setActionToast(`⚠️ No se pudo cancelar el Clip ${clipNo}: ${err?.message || 'error desconocido'}`);
    } finally {
      setCancellingJobId('');
      setRenderJobsTick((t) => t + 1);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#0c0a08] text-slate-100">
      {/* TOP HEADER BAR FOR VIRAL CLIPS */}
      <div className="bg-gradient-to-r from-[#17120c] via-[#13100d] to-slate-950 border-b border-amber-500/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-amber-400 to-orange-600 flex items-center justify-center text-slate-950 font-black shadow-lg shadow-amber-500/20">
            ⚡
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-black text-amber-200 tracking-tight">
                VIRAL CLIPS STUDIO
              </h2>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-500/20 border border-amber-400/40 text-amber-300">
                OpusClip IA + Reels 9:16
              </span>
            </div>
            <p className="text-xs text-slate-400">
              Detecta los momentos con mayor retención, agrega captions dinámicos palabra por palabra y exporta Reels 9:16 listos para publicar.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {actionToast && (
            <div className="px-3 py-1.5 rounded-xl bg-emerald-950/90 border border-emerald-500/40 text-emerald-200 text-xs font-semibold flex items-center gap-2">
              <span>{actionToast}</span>
              <button
                onClick={() => setActionToast('')}
                className="text-emerald-400 hover:text-white cursor-pointer"
              >
                ✕
              </button>
            </div>
          )}

        </div>
      </div>

      {/* MAIN CONTENT AREA */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4 max-w-[1600px] w-full mx-auto">
        {/* Viral Clips or Tráileres (12/10/2026): each shows only its own options; the page opens each documentary in
            the one used last there */}
        {sourceMode === 'doc' && (
          <div
            className={`grid grid-cols-2 ${canShowColaVideosTab ? 'sm:grid-cols-5' : 'sm:grid-cols-4'} gap-2 bg-[#14110d] border border-amber-500/25 rounded-2xl p-2`}
            role="tablist"
          >
            {(
              [
                ['clips', '⚡ Viral Clips', 'Los clips del documental: elegirlos, ajustarlos y guardarlos'],
                ['trailers', '🎬 Tráileres', 'Los cuatro tráileres del documental: guion, vista previa y guardar'],
                ['pov_contemplative', '👁️ POV Contemplativo', 'Video vertical 9:16 contemplativo de 70 s (7 escenas × 10 s), sin voz ni música, un único texto inicial'],
                ['explorer', '🧭 Format Explorer', 'Experimentos de formatos nuevos (9:16, >62 s, inglés): estudio 6 redes, sorteo al azar y formatos guardados'],
                ...(canShowColaVideosTab
                  ? ([['cola', '📋 Cola de Videos', 'Cola compartida en vivo: producción, en cola, por aprobar (OK, subir), aprobados y publicados']] as const)
                  : []),
              ] as const
            ).map(([section, label, tip]) => (
              <button
                key={section}
                type="button"
                role="tab"
                aria-selected={viralSection === section}
                title={section === 'clips' && selectedDocId && !isDocExported(selectedDocId) ? 'Este documental aún no está exportado: se abren los clips del primero de la lista' : tip}
                onClick={() => {
                  if (section === 'cola') {
                    setColaMounted(true);
                    setViralSection('cola');
                    return;
                  }
                  if (section === 'explorer') {
                    setExplorerMounted(true);
                    setViralSection('explorer');
                    return;
                  }
                  if (section === 'pov_contemplative') {
                    setPovContemplativeMounted(true);
                    setViralSection('pov_contemplative');
                    return;
                  }
                  // From a documentary not exported yet, «Viral Clips» opens the first exported one of the list
                  if (section === 'clips' && selectedDocId && !isDocExported(selectedDocId)) {
                    const first = docsByLastPublished.find((d) => isDocExported(d.id));
                    if (first) {
                      writeViralLastView(first.id, 'clips', Date.now());
                      setViralSection('clips');
                      setSelectedDocId(first.id);
                    }
                    return;
                  }
                  chooseViralView(section === 'clips' ? 'clips' : trailerViewOf(trailerSlot));
                }}
                className={`py-2.5 rounded-xl text-sm font-black cursor-pointer transition ${
                  viralSection === section
                    ? 'bg-amber-500 text-slate-950 shadow'
                    : 'bg-slate-950 border border-slate-800 text-slate-300 hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {explorerMounted && (
          <div className={viralSection === 'explorer' ? '' : 'hidden'}>
            <FormatExplorerPanel api={viralApi} notify={setActionToast} />
          </div>
        )}
        {povContemplativeMounted && (
          <div className={viralSection === 'pov_contemplative' ? '' : 'hidden'}>
            <PovContemplativePanel
              docId={selectedDocId}
              docTitle={String(documentaries.find((d) => d.id === selectedDocId)?.title || '')}
              docs={docsByLastPublished.map((d) => ({ id: d.id, title: String(d.title || d.id) }))}
              onSelectDoc={(id) => {
                setSelectedDocId(id);
                if (onSelectDoc) onSelectDoc(id);
              }}
              api={viralApi}
              notify={setActionToast}
            />
          </div>
        )}
        {colaMounted && canShowColaVideosTab && (
          <div className={viralSection === 'cola' ? '' : 'hidden'}>
            <ViralColaVideosPanel active={viralSection === 'cola'} />
          </div>
        )}
        {viralSection !== 'explorer' && viralSection !== 'pov_contemplative' && viralSection !== 'cola' && (
          <>
        {/* STEP 1 & 2: VIDEO SOURCE + OPUSCLIP AI SETTINGS */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Left 7 cols: Source Selector (the whole width in Tráileres, which only needs the documentary) */}
          <div
            className={`${trailersView ? 'lg:col-span-12' : 'lg:col-span-7'} bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 space-y-3.5 shadow-xl`}
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-black uppercase tracking-wider text-amber-300 flex items-center gap-1.5">
                <Film className="w-4 h-4" /> {trailersView ? 'Documental' : '1. Origen del Video a Clipear'}
              </span>
              <div className={`flex items-center gap-1.5 bg-slate-950 p-1 rounded-xl border border-slate-800 ${trailersView ? 'hidden' : ''}`}>
                <button
                  type="button"
                  onClick={() => setSourceMode('doc')}
                  className={`px-3 py-1 rounded-lg text-xs font-bold cursor-pointer transition ${
                    sourceMode === 'doc'
                      ? 'bg-amber-500 text-slate-950 shadow'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  🎬 Documental Huellas
                </button>
                <button
                  type="button"
                  onClick={() => setSourceMode('text')}
                  className={`px-3 py-1 rounded-lg text-xs font-bold cursor-pointer transition ${
                    sourceMode === 'text'
                      ? 'bg-amber-500 text-slate-950 shadow'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  📝 Título + Texto
                </button>
                <button
                  type="button"
                  onClick={() => setSourceMode('upload')}
                  className={`px-3 py-1 rounded-lg text-xs font-bold cursor-pointer transition ${
                    sourceMode === 'upload'
                      ? 'bg-amber-500 text-slate-950 shadow'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  💻 Subir Video MP4
                </button>
                <button
                  type="button"
                  onClick={() => setSourceMode('youtube')}
                  className={`px-3 py-1 rounded-lg text-xs font-bold cursor-pointer transition ${
                    sourceMode === 'youtube'
                      ? 'bg-amber-500 text-slate-950 shadow'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  🔗 Link de YouTube
                </button>
              </div>
            </div>

            {sourceMode === 'doc' && (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={selectedDocId}
                    // (touching the list asks for the latest order first)
                    onFocus={() => {
                      refreshViralPublishedNow();
                      setExportedDocsTick((t) => t + 1);
                    }}
                    onPointerDown={() => refreshViralPublishedNow()}
                    onChange={(e) => {
                      setSelectedDocId(e.target.value);
                      if (onSelectDoc) onSelectDoc(e.target.value);
                    }}
                    className="flex-1 min-w-[240px] bg-slate-950 border border-amber-500/40 rounded-xl px-3 py-2 text-xs font-bold text-amber-200 outline-none"
                  >
                    {docsForSelector.map((d) => (
                      <option key={d.id} value={d.id}>
                        {viralDoneDocIds.has(d.id) ? '✅ ' : ''}
                        {d.title} ({(d.clips || []).length} clips)
                        {viralDoneDocIds.has(d.id) ? ' — Virales publicados' : ''}
                        {!isDocExported(d.id) ? ' — sin exportar (solo tráileres)' : ''}
                      </option>
                    ))}
                  </select>
                  {isLoadingSource && (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin text-amber-300 self-center" />
                  )}
                </div>
                {/* Where the story happens ("Ciudad, País"): for the location tag when publishing; written by hand */}
                {(() => {
                  const placeDoc = documentaries.find((d) => d.id === selectedDocId) || null;
                  if (!placeDoc) return null;
                  const saved = String(placeDoc.viralStoryPlace || '').trim();
                  const guess = saved ? '' : guessStoryPlace(placeDoc.historicalLocation || '');
                  const shown = storyPlaceDraft !== null && storyPlaceDraftDocId === placeDoc.id ? storyPlaceDraft : saved || guess;
                  const commit = () => {
                    if (storyPlaceDraft === null || storyPlaceDraftDocId !== placeDoc.id) return;
                    const next = storyPlaceDraft.replace(/\s+/g, ' ').trim();
                    setStoryPlaceDraft(null);
                    if (next !== saved && onSaveStoryPlace) onSaveStoryPlace(placeDoc.id, next);
                  };
                  return (
                    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-950/30 px-3 py-2">
                      <span className="text-xs font-black text-emerald-200 shrink-0">📍 Lugar de la historia</span>
                      <input
                        type="text"
                        value={shown}
                        placeholder="Ciudad, País"
                        onChange={(e) => {
                          setStoryPlaceDraftDocId(placeDoc.id);
                          setStoryPlaceDraft(e.target.value);
                        }}
                        onBlur={commit}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                          if (e.key === 'Escape') setStoryPlaceDraft(null);
                        }}
                        className="flex-1 min-w-[180px] bg-slate-950 border border-emerald-500/40 focus:border-emerald-300 rounded-lg px-2.5 py-1.5 text-sm font-bold text-white outline-none"
                        title="Ciudad y país donde se desarrolla la historia. Escríbelo y pulsa Enter para guardarlo."
                      />
                      {!saved && guess && storyPlaceDraft === null && (
                        <span className="text-[10px] text-emerald-300/80 shrink-0">sugerido (cámbialo y pulsa Enter)</span>
                      )}
                      <ViralCopyButton getText={() => shown} label="📋 Copiar" disabled={!shown} />
                    </div>
                  );
                })()}
              </div>
            )}

            {sourceMode === 'upload' && (
              <div className="border-2 border-dashed border-amber-500/40 rounded-xl p-4 bg-slate-950/60 flex flex-col sm:flex-row items-center justify-between gap-3">
                <div className="text-xs text-slate-300">
                  <div className="font-bold text-amber-200">
                    Selecciona cualquier video desde tu Mac (.MP4, .MOV, .WEBM)
                  </div>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    El servidor extraerá el audio y generará la transcripción palabra por palabra automáticamente.
                  </div>
                </div>
                <label className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs cursor-pointer shrink-0 flex items-center gap-1.5 shadow">
                  <Upload className="w-3.5 h-3.5" />
                  <span>Elegir Video Local</span>
                  <input
                    type="file"
                    accept="video/*"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) handleUploadLocalVideo(f);
                    }}
                  />
                </label>
              </div>
            )}

            {sourceMode === 'youtube' && (
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <input
                  type="url"
                  value={youtubeUrlInput}
                  onChange={(e) => setYoutubeUrlInput(e.target.value)}
                  placeholder="https://www.youtube.com/watch?v=... o https://youtu.be/..."
                  className="flex-1 bg-slate-950 border border-slate-700 focus:border-amber-400 rounded-xl px-3 py-2 text-xs text-white outline-none"
                />
                <button
                  type="button"
                  onClick={handleIngestYoutube}
                  disabled={isLoadingSource}
                  className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white font-black text-xs cursor-pointer flex items-center justify-center gap-1.5 shrink-0 disabled:opacity-50"
                >
                  <Globe className="w-3.5 h-3.5" />
                  <span>{isLoadingSource ? 'Descargando...' : 'Cargar de YouTube'}</span>
                </button>
              </div>
            )}

            {sourceMode === 'text' && (
              <div className="space-y-3 bg-slate-950/70 border border-amber-500/30 rounded-xl p-3.5">
                <div className="text-[11px] text-amber-200/90 leading-relaxed">
                  Pide una receta 100 % nueva (escenas, voz y música nuevas) pegando solo el <strong>título</strong> y el{' '}
                  <strong>texto de la voz narrativa</strong> (también acepta subtítulos <code>.srt</code>). No importa ni copia carpetas.
                </div>
                {textSources.length > 0 && (
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[11px] font-bold text-slate-300">Textos guardados:</span>
                    <select
                      value=""
                      onChange={(e) => {
                        const chosen = textSources.find((s) => s.id === e.target.value);
                        if (!chosen) return;
                        setTextRecipeTitle(chosen.title);
                        setTextRecipeStory(chosen.storyText);
                        setTextRecipeSourceId(chosen.id);
                        invalidateTextRecipePrompt();
                      }}
                      className="flex-1 min-w-[200px] bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-amber-200 outline-none"
                    >
                      <option value="">— Elegir un texto guardado ({textSources.length}) —</option>
                      {textSources.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.title} ({s.lineCount || 0} frases)
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={textRecipeTitle}
                    onChange={(e) => {
                      setTextRecipeTitle(e.target.value);
                      setTextRecipeSourceId('');
                      invalidateTextRecipePrompt();
                    }}
                    placeholder="Título del documental o tema (ej. Ep. 04 Alcatraz)"
                    className="bg-slate-900 border border-slate-700 focus:border-amber-400 rounded-xl px-3 py-2 text-xs text-slate-100 outline-none"
                  />
                  <input
                    type="text"
                    value={textRecipeClipTitle}
                    onChange={(e) => {
                      setTextRecipeClipTitle(e.target.value);
                      invalidateTextRecipePrompt();
                    }}
                    placeholder="Ángulo o título del clip (opcional)"
                    className="bg-slate-900 border border-slate-700 focus:border-amber-400 rounded-xl px-3 py-2 text-xs text-slate-100 outline-none"
                  />
                </div>
                <textarea
                  rows={6}
                  value={textRecipeStory}
                  onChange={(e) => {
                    setTextRecipeStory(e.target.value);
                    invalidateTextRecipePrompt();
                  }}
                  placeholder="Pega aquí el texto de la voz narrativa o el contenido de un archivo .srt..."
                  className="w-full bg-slate-900 border border-slate-700 focus:border-amber-400 rounded-xl px-3 py-2 text-xs text-slate-100 outline-none font-mono"
                />
                {textRecipeErr && (
                  <div className="text-xs font-bold text-rose-300 bg-rose-950/50 border border-rose-500/40 rounded-lg px-3 py-2">
                    {textRecipeErr}
                  </div>
                )}
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    disabled={textRecipeBusy}
                    onClick={async () => {
                      const reqId = ++textRecipeReqIdRef.current;
                      try {
                        textRecipeAbortRef.current?.abort();
                      } catch {}
                      const ac = new AbortController();
                      textRecipeAbortRef.current = ac;
                      setTextRecipeErr('');
                      setTextRecipePrompt('');
                      setTextRecipeMeta(null);
                      setTextRecipeBusy(true);
                      try {
                        const r = await fetch(viralApi('/api/viral-clips/original/order-from-text'), {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          signal: ac.signal,
                          body: JSON.stringify({
                            docTitle: textRecipeTitle,
                            clipTitle: textRecipeClipTitle,
                            storyText: textRecipeStory,
                            ...(textRecipeSourceId ? { sourceId: textRecipeSourceId } : {}),
                          }),
                        });
                        const data = await r.json().catch(() => null);
                        if (reqId !== textRecipeReqIdRef.current) return;
                        if (!r.ok || !data?.ok) {
                          setTextRecipeErr(data?.error || 'No se pudo preparar la receta.');
                        } else {
                          setTextRecipePrompt(String(data.prompt || ''));
                          setTextRecipeSourceId(String(data.sourceId || ''));
                          setTextRecipeMeta({
                            lineCount: Number(data.lineCount) || 0,
                            sourceId: String(data.sourceId || ''),
                            clipId: String(data.clipId || ''),
                          });
                          setActionToast(`✅ Receta lista (${data.lineCount} frases)`);
                          fetch(viralApi('/api/viral-clips/text-sources'), { cache: 'no-store' })
                            .then((res) => (res.ok ? res.json() : null))
                            .then((d) => {
                              if (d?.ok && Array.isArray(d.sources)) setTextSources(d.sources);
                            })
                            .catch(() => {});
                        }
                      } catch {
                        if (reqId === textRecipeReqIdRef.current) {
                          setTextRecipeErr('No se pudo conectar con la Mac para preparar la receta.');
                        }
                      } finally {
                        if (reqId === textRecipeReqIdRef.current) setTextRecipeBusy(false);
                      }
                    }}
                    className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs cursor-pointer disabled:opacity-50"
                  >
                    {textRecipeBusy ? 'Preparando...' : '✨ Preparar receta 100 % nueva'}
                  </button>
                  {textRecipePrompt && (
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard?.writeText(textRecipePrompt).catch(() => {});
                        setActionToast('📋 Pedido copiado para pegar en Gemini');
                      }}
                      className="px-3.5 py-2 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-200 font-bold text-xs cursor-pointer"
                    >
                      📋 Copiar pedido para Gemini
                    </button>
                  )}
                  {textRecipeMeta && (
                    <span className="text-[11px] text-emerald-300 font-mono">
                      {textRecipeMeta.lineCount} frases limpias listas
                    </span>
                  )}
                </div>
                {textRecipePrompt && (
                  <textarea
                    readOnly
                    rows={5}
                    value={textRecipePrompt}
                    className="w-full bg-black/70 border border-emerald-500/30 rounded-xl p-2.5 text-[11px] text-emerald-100 font-mono outline-none"
                  />
                )}
              </div>
            )}

            {/* The clip told again with its own words, scenes and song (12/28/2026) */}
            {sourceMode === 'doc' && selectedDocId && selectedClip && !trailersView && (
              <ViralOriginalPanel
                key={`${selectedDocId}|${selectedClip.id}`}
                docId={selectedDocId}
                clipId={selectedClip.id}
                title={selectedClip.hookBannerText || selectedClip.title}
                hook={String(selectedClip.title || '')}
                now={transcriptSegments
                  .filter((sg) => sg.end > selectedClip.startSec && sg.start < selectedClip.endSec)
                  .map((sg) => sg.text)
                  .join(' ')}
                lang={selectedClipLang}
                docTitle={String(documentaries.find((d) => d.id === selectedDocId)?.title || '')}
                look={{
                  captionStyle: selectedClip.captionStyle,
                  wordsPerLine,
                  fontSizeScale,
                  captionYPercent,
                  showHookBanner,
                  titleStyle,
                  showYoutubeNotice,
                  showCover,
                  docStyle: lookStyle,
                  captionsOff: selectedClip.captionsOff === true,
                  clipNumber: Math.max(1, viralClips.findIndex((c) => c.id === selectedClip.id) + 1),
                }}
                api={viralApi}
                media={viralMedia}
                CopyButton={ViralCopyButton}
                notify={setActionToast}
                onAskGemini={(prompt) =>
                  dispatchViralGeminiOrder(buildGeminiViralPayload(prompt, documentaries.find((d) => d.id === selectedDocId) || null))
                }
              />
            )}

            {/* The clip's language (12/09/2026): its texts, voice and captions; beside «Crear vista previa 9:16», which is made in that language */}
            {sourceMode === 'doc' && selectedClip && !trailersView && (
              <div className="mt-2 rounded-xl border border-slate-700/70 bg-slate-950/50 px-2.5 py-2 space-y-1.5 text-xs">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold text-amber-300">🌐 Idioma del clip:</span>
                  {VIRAL_LANGS.map((l) => (
                    <button
                      key={l}
                      type="button"
                      onClick={() => switchClipLang(l)}
                      className={`px-2.5 py-1 rounded-lg font-bold cursor-pointer ${
                        selectedClipLang === l ? 'bg-amber-400 text-slate-950' : 'bg-slate-900 text-slate-300 border border-slate-700'
                      }`}
                    >
                      {VIRAL_LANG_FLAG[l]} {VIRAL_LANG_LABEL[l]}
                    </button>
                  ))}
                  <span className="text-[10px] text-slate-400">
                    {selectedClipOtherLang ? 'voz de la Etapa 11' : 'voz original del documental'}
                    {selectedClipPlayedSec > 0 ? ` · dura ${Math.round(selectedClipPlayedSec)} s` : ''}
                  </span>
                </div>
                {selectedClipPlayedSec > 0 && selectedClipPlayedSec < VIRAL_CLIP_SHORT_SEC - 0.5 && (
                  <p className="text-[11px] text-amber-300">
                    ⚠️ Este clip dura {Math.round(selectedClipPlayedSec)} s: los Viral Clips tienen que durar más de 1 minuto (TikTok solo paga a partir
                    de 1 minuto).{selectedClip.published ? ' Ya está publicado: no se cambia.' : ''}
                  </p>
                )}
                {!selectedClip.textsByLang?.[selectedClipLang] && (selectedClip.textsByLang?.es || selectedClip.textsByLang?.en) && (
                  <p className="text-[11px] text-amber-300">
                    ⚠️ Este clip no trae textos en {selectedClipLang === 'en' ? 'inglés' : 'español'}: escríbelos abajo o vuelve a pedir los clips a
                    Gemini (ahora los devuelve en los dos idiomas).
                  </p>
                )}
                {selectedClipOtherLang && langTranscript?.docId === selectedDocId && langTranscript.lang === selectedClipLang && (
                  <>
                    {langTranscript.loading && langTranscript.segments.length === 0 && !langTranscript.missing && (
                      <p className="text-[11px] text-slate-400">⏳ Leyendo la pista en {selectedClipLang === 'en' ? 'inglés' : 'español'} de la Etapa 11…</p>
                    )}
                    {langTranscript.missing && (
                      <div className="text-[11px] text-amber-200 space-y-1">
                        <p>⚠️ {langTranscript.missing}</p>
                        {langTrackJob && langTrackJob.docId === selectedDocId && langTrackJob.lang === selectedClipLang ? (
                          <p className={langTrackJob.error ? 'text-rose-300' : 'text-amber-300'}>
                            {langTrackJob.error ? `⚠️ No se pudo crear la voz: ${langTrackJob.error}` : `⚙️ ${langTrackJob.text}`}
                          </p>
                        ) : null}
                        {!langTranscript.inIcloud &&
                          (!langTrackJob || langTrackJob.docId !== selectedDocId || langTrackJob.lang !== selectedClipLang || langTrackJob.error) && (
                          <button
                            type="button"
                            onClick={() => void startLangTrack(selectedClipLang)}
                            className="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-black cursor-pointer"
                          >
                            🎙️ Crear la voz en {selectedClipLang === 'en' ? 'inglés' : 'español'} (Etapa 11)
                          </button>
                        )}
                      </div>
                    )}
                    {!langTranscript.missing && langTranscript.segments.length > 0 && !langTranscript.aligned && (
                      <p className="text-[11px] text-slate-400">
                        ⏳ La Mac está colocando las palabras de esa voz (unos minutos): los subtítulos quedan exactos cuando termine.
                      </p>
                    )}
                    {!langTranscript.missing && langTranscript.stale && (
                      <p className="text-[11px] text-amber-300">
                        ⚠️ El montaje del editor cambió después de crear esa voz: si algo no cuadra, vuelve a crearla en la Etapa 11.
                      </p>
                    )}
                  </>
                )}
              </div>
            )}
            {sourceMode === 'doc' && selectedClip && clipPartsKey && !trailersView && (() => {
              // What the Mac says about the 9:16 picture of the clip on screen (an answer for other times is old)
              const mine = viralMaster && viralMaster.forKey === clipPartsKey ? viralMaster : null;
              const state = useMasterSource && (!mine || mine.state === 'ready') ? 'ready' : mine ? mine.state : 'asking';
              const lastErrorLine = String(mine?.lastError || '').split('\n').filter(Boolean).slice(-1)[0] || '';
              return (
                <div
                  className={`mt-2 px-3 py-2 rounded-xl text-xs leading-relaxed border ${
                    state === 'ready'
                      ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-100'
                      : state === 'error'
                      ? 'bg-rose-950/60 border-rose-500/50 text-rose-100'
                      : 'bg-amber-950/50 border-amber-500/40 text-amber-100'
                  }`}
                >
                  {state === 'ready' ? (
                    <>
                      <span className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          🎞 Vista previa 9:16 de este clip lista: sale directo del editor, con su encuadre escena por escena.
                          {mine?.titleCardWait
                            ? ' ⏳ Quitando los rótulos 16:9 que caen dentro del clip: se verá en cuanto esté (alrededor de un minuto).'
                            : mine?.cutPending
                            ? ' ⏳ Uniendo sus trozos como quedará el clip (un corte por escena, música seguida): unos segundos; cambia sola cuando pares el clip.'
                            : ''}
                        </span>
                        <button
                          type="button"
                          onClick={() => void regeneratePreviewForClip()}
                          disabled={regeneratingPreview}
                          title="Borra la vista previa 9:16 de este clip y la vuelve a hacer con el editor tal como está ahora"
                          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-emerald-500/40 text-emerald-100 font-bold text-xs cursor-pointer disabled:opacity-50 disabled:cursor-wait"
                        >
                          {regeneratingPreview ? '⏳ Regenerando…' : '🔄 Regenerar vista previa'}
                        </button>
                      </span>
                    </>
                  ) : state === 'idle' ? (
                    <span className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        🎞 La vista previa 9:16 de este clip aún no está hecha
                        {sourceVideoUrl && !titleCardWait ? ' (mientras tanto se ve el video 16:9 recortado)' : ''}.
                      </span>
                      <button
                        type="button"
                        onClick={askStretchForClip}
                        className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs cursor-pointer"
                      >
                        🎬 Crear vista previa 9:16
                      </button>
                    </span>
                  ) : state === 'asking' ? (
                    // The Mac has not answered yet (busy, or the iPhone is finding it again): the button is here all
                    // the same (12/12/2026: from the iPhone it never showed while the Mac was slow); the order goes
                    // with the next question the Mac answers
                    <span className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {askedStretchKeysRef.current.has(clipPartsKey)
                          ? '⏳ Vista previa 9:16 pedida: la Mac la empieza en cuanto conteste (está ocupada o reconectando).'
                          : '⏳ Preguntando a la Mac por la vista previa 9:16 de este clip (si está ocupada, tarda en contestar).'}
                      </span>
                      {!askedStretchKeysRef.current.has(clipPartsKey) && (
                        <button
                          type="button"
                          onClick={askStretchForClip}
                          className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs cursor-pointer"
                        >
                          🎬 Crear vista previa 9:16
                        </button>
                      )}
                    </span>
                  ) : state === 'no_recipe' ? (
                    <>
                      ⏳ Falta que el editor mande sus ajustes: abre este documental en el Editor de Video en la Mac y espera
                      unos segundos.{sourceVideoUrl && !titleCardWait ? ' Mientras tanto se ve el video 16:9 recortado.' : ''}
                    </>
                  ) : state === 'error' ? (
                    <>⚠️ No se pudo preparar el 9:16 de este clip: {lastErrorLine || 'error del exportador'}</>
                  ) : mine?.downloading ? (
                    <>
                      ☁️ Bajando de iCloud a la Mac {mine.downloading} archivo{mine.downloading === 1 ? '' : 's'} que usa este
                      clip (sus escenas, la voz o la música estaban solo en iCloud). Al terminar se prepara su 9:16 solo
                      {sourceVideoUrl && !titleCardWait ? '; mientras tanto se ve el video 16:9 recortado, con sus subtítulos y título propios' : ''}.
                    </>
                  ) : (
                    <>
                      ⚙️ Preparando el 9:16 de este clip desde el editor{titleCardWait ? ', sin los rótulos 16:9 que caen dentro del clip' : ''}
                      {mine?.progressPct ? ` (${mine.progressPct}%)` : ''}
                      {mine?.waiting ? ` — en cola: ${mine.waitingFor || 'el exportador de la Mac está ocupado'}` : ''}. Solo se hace el tramo del clip
                      {mine?.besideExport
                        ? ' (la Mac también está exportando un video: este tramo se hace a la par, más despacio de lo normal, sin esperar a que termine)'
                        : ' (alrededor de un minuto)'}
                      {sourceVideoUrl && !titleCardWait ? '; mientras tanto se ve el video 16:9 recortado' : ''}.
                    </>
                  )}
                </div>
              );
            })()}

            {/* No button to download the 16:9 master from iCloud any more: clips come straight from the editor
                (each one gets its own 9:16 stretch), so those gigabytes are never needed */}

            {/* Scenes in step with the voice: for this documentary's viral clips only (the editor is not touched) */}
            {sourceMode === 'doc' && !trailersView && sceneSync && sceneSync.docId === selectedDocId && sceneSync.hasTimeline && (
              <label
                className="bg-slate-950/90 border border-slate-800 rounded-xl px-3 py-2 flex items-start gap-2 text-xs cursor-pointer"
                title="Cada escena empieza cuando empieza su narración. Solo cambia los Viral Clips de este documental; el editor y el documental quedan igual."
              >
                <input
                  type="checkbox"
                  className="mt-0.5 accent-amber-500"
                  checked={sceneSync.on}
                  disabled={sceneSyncBusy}
                  onChange={(e) => void changeSceneSync(e.target.checked)}
                />
                <span className="text-slate-300">
                  <span className="font-bold">🎬 Escenas al ritmo de la voz</span>
                  <span className="text-slate-500"> (solo en los clips; el editor no cambia)</span>
                  {sceneSync.on && (
                    <span className={`block text-[10px] ${sceneSync.applied ? 'text-emerald-300' : 'text-amber-300'}`}>
                      {sceneSync.applied
                        ? `Activo: ${sceneSync.matched} de ${sceneSync.scenes} escenas empiezan con su narración (la que más se movió, ${sceneSync.maxShiftSec.toFixed(1)} s).`
                        : sceneSync.note || 'No se pudo aplicar.'}
                    </span>
                  )}
                </span>
              </label>
            )}

            {/* Source Status Banner */}
            <div
              className={`bg-slate-950/90 border border-slate-800 rounded-xl px-3 py-2 flex items-center justify-between gap-2 text-xs ${
                trailersView ? 'hidden' : ''
              }`}
            >
              <span className="text-slate-300 truncate">
                {isLoadingSource ? '⏳ ' : ''}
                {sourceStatusMsg || 'Selecciona una fuente de video para comenzar.'}
              </span>
              {transcriptSegments.length > 0 && (
                <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-mono shrink-0">
                  {transcriptSegments.length} segmentos • {formatMMSS(sourceDurationSec)}
                </span>
              )}
            </div>
          </div>

          {/* Right 5 cols: OpusClip Curation Settings + Analyze Button (Viral Clips only) */}
          <div
            className={`lg:col-span-5 bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 space-y-3 shadow-xl flex flex-col justify-between ${
              trailersView ? 'hidden' : ''
            }`}
          >
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-black uppercase tracking-wider text-amber-300 flex items-center gap-1.5">
                  <Wand2 className="w-4 h-4" /> 2. Motor de Curación Viral (OpusClip IA)
                </span>
              </div>

              <div className="grid grid-cols-3 gap-2 text-xs">
                <div>
                  <label className="block text-[10px] text-slate-400 font-bold mb-1">
                    Duración del Clip
                  </label>
                  <select
                    value={targetDurationRange}
                    onChange={(e) => setTargetDurationRange(e.target.value as any)}
                    className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs font-bold text-slate-200"
                  >
                    <option value="15_30">⚡ 15s – 30s</option>
                    <option value="30_60">🔥 30s – 60s</option>
                    <option value="60_90">💰 62s – 90s (TikTok paga desde 1 min)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[10px] text-slate-400 font-bold mb-1">
                    Cantidad de Clips
                  </label>
                  <select
                    value={desiredClipCount}
                    onChange={(e) => setDesiredClipCount(Number(e.target.value))}
                    className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs font-bold text-slate-200"
                  >
                    <option value={0}>Auto (recomendado)</option>
                    <option value={3}>Top 3 Virales</option>
                    <option value={5}>Top 5 Virales</option>
                    <option value={8}>Top 8 Virales</option>
                    <option value={10}>Top 10 Virales</option>
                  </select>
                </div>

              </div>

              <div className="grid grid-cols-1 gap-2">
                <input
                  type="text"
                  value={customTopicFilter}
                  onChange={(e) => setCustomTopicFilter(e.target.value)}
                  placeholder="Filtro opcional (ej. momentos más dramáticos, cifras...)"
                  className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 outline-none"
                />
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <button
                type="button"
                disabled={transcriptSegments.length === 0}
                onClick={async () => {
                  if (sourceMode === 'doc' && transcriptDocIdRef.current !== selectedDocId) {
                    setActionToast('⏳ La narración de este documental todavía se está cargando. Espera un momento y vuelve a pedirlo.');
                    return;
                  }
                  // The documentary's design is asked for in the same order (unless it is fixed)
                  // (no longer: the design is the documentary's one, asked in the Etapa 12, 12/13/2026)
                  const wantsStyle = false as boolean;
                  const styleRequest = wantsStyle
                    ? buildViralStyleRequest((await fetchOtherDocStyles()).map((o) => ({ title: o.title, style: o.style })))
                    : '';
                  // The documentary's graphics without their text in the other language come back with it, for
                  // the clips published in that language (12/09/2026)
                  const graphicsLang: ViralLang = docLanguage === 'en' ? 'es' : 'en';
                  const graphicsToTranslate =
                    sourceMode === 'doc' && viralGraphicsCfg.docId === selectedDocId && !viralGraphicsCfg.off
                      ? localizeViralGraphics(viralGraphicsCfg.list, viralGraphicsCfg.textsByLang?.[graphicsLang], graphicsLang).missing
                      : [];
                  let otherTrack: TranscriptSegmentItem[] | null =
                    langTranscript && langTranscript.docId === selectedDocId && langTranscript.lang === graphicsLang && langTranscript.aligned
                      ? langTranscript.segments
                      : null;
                  if (!otherTrack && graphicsToTranslate.length > 0) {
                    try {
                      const r = await fetch(
                        viralApi(`/api/viral-clips/lang-transcript?docId=${encodeURIComponent(selectedDocId)}&lang=${graphicsLang}`),
                        { cache: 'no-store' }
                      );
                      const data = r.ok ? await r.json() : null;
                      if (data?.aligned && Array.isArray(data.segments) && data.segments.length) otherTrack = data.segments;
                    } catch {}
                  }
                  const graphicsRequest = buildViralGraphicsTranslationRequest(
                    graphicsToTranslate,
                    graphicsLang,
                    otherTrack
                      ? (g) =>
                          (otherTrack || [])
                            .filter((sg) => sg.end >= g.startSec - 10 && sg.start <= g.startSec + 8)
                            .slice(0, 5)
                            .map((sg) => sg.text)
                            .join(' ')
                      : undefined
                  );
                  const minDur =
                    targetDurationRange === '15_30' ? 18 : targetDurationRange === '60_90' ? 62 : 30;
                  const maxDur =
                    targetDurationRange === '15_30' ? 32 : targetDurationRange === '60_90' ? 90 : 58;
                  const formattedTranscript = transcriptSegments
                    .map(
                      (s, idx) =>
                        `[${idx + 1}] (${Number(s.start).toFixed(1)}s - ${Number(s.end).toFixed(
                          1
                        )}s): ${s.text}`
                    )
                    .join(' // ');
                  // What the full documentary is (the viral clips exist to make people want to watch it)
                  const ctxDoc: any =
                    sourceMode === 'doc' ? documentaries.find((d) => d.id === selectedDocId) || null : null;
                  const ctxLines = [
                    ctxDoc?.publishTitle ? `YouTube title of the full documentary: "${ctxDoc.publishTitle}"` : '',
                    ctxDoc?.clip1Line2Hook ? `What the documentary reveals: "${ctxDoc.clip1Line2Hook}"` : '',
                    ctxDoc?.historicalTime ? `Era: ${ctxDoc.historicalTime}` : '',
                    ctxDoc?.historicalLocation ? `Place: ${ctxDoc.historicalLocation}` : '',
                    ctxDoc?.clip1Line1LocationTime ? `Setting: ${ctxDoc.clip1Line1LocationTime}` : '',
                  ].filter(Boolean);
                  const docContextBlock = ctxLines.length
                    ? ` DOCUMENTARY CONTEXT (the full video these clips promote): ${ctxLines.join('; ')}.`
                    : '';
                  // Clips already posted stay in the list as they are: Gemini is told which, so it does not send the
                  // same clip again (their lines may still be used inside a new, different clip)
                  const publishedNow = sourceMode === 'doc' ? viralClips.filter((c) => c.published) : [];
                  const publishedBlock = publishedNow.length
                    ? ` ALREADY PUBLISHED CLIPS (they stay as they are; do NOT return any of them again, nor a clip that tells the same story with the same opening): ${publishedNow
                        .map((c) => `"${c.hookBannerText || c.title}" (${Number(c.startSec).toFixed(1)}s–${Number(c.endSec).toFixed(1)}s)`)
                        .join('; ')}. A NEW clip MAY reuse stretches of those ranges when it tells a different, longer story around them.`
                    : '';
                  const webPrompt = `Act as OpusClip Pro and an expert viral short-form video editor. From the following timestamped ${
                    docLanguage === 'en' ? 'English' : 'Spanish'
                  } transcript of "${
                    (ctxDoc?.publishTitle as string) || sourceTitle
                  }",${docContextBlock} ${desiredClipCount > 0 ? `select the ${desiredClipCount} most viral standalone clips` : 'decide yourself how many standalone clips this transcript genuinely supports with strong viral potential (at most about one per 75 seconds of narration, so a longer documentary can give more, never fewer than 3, and never a weak one just to reach a number), and select them'}, each lasting between ${minDur}s and ${maxDur}s IN TOTAL${
                    targetDurationRange === '60_90'
                      ? ' (HARD MINIMUM: never a clip under 62 seconds, because TikTok only pays for videos longer than one minute; reach the length with more real content of the same story, joining pieces if needed, never with filler)'
                      : ''
                  }.${publishedBlock} CLIP STRUCTURE: a clip is built from 1 to 4 pieces ("segments") of the transcript, ALWAYS in chronological order (never a flash-forward, hook teaser or any later moment placed before an earlier one). Use several pieces only when cutting out filler, a tangent or a slow passage makes the clip stronger: skip what is in between and keep the best lines. Every piece starts at the beginning of a phrase and ends at the end of a phrase (never in the middle of a sentence), is at least 4 seconds long, and the pieces together must read as one clear, self-contained story. FORBIDDEN LINES (never inside any piece, not even partly): the documentary's YouTube hook that promises what the video will show ("En los próximos minutos descubrirás…" and whatever that sentence goes on to say), the full channel call ("Si quieres seguir cruzando el umbral del tiempo para vivir la historia desde dentro, dale like a este video, compártelo y suscríbete…"), the short slogan ("${CHANNEL_SLOGAN.es}"), and the closing invitation ("Déjanos saber en los comentarios…"), and their English versions in an English transcript. End the piece before such a line or start it after; a clip must never open, close or pass through one of them. The first piece opens with the strongest possible line, because the first 3 seconds decide whether people keep watching. If the moment already works as one continuous stretch, use a single piece. The clip length is the SUM of its pieces. CRITICAL OUTPUT LANGUAGE REQUIREMENT: Return ONLY a valid JSON object (no markdown commentary) where all audience-facing text fields ("title", "viralityReason", "hookBannerText", "socialCaption", "hashtags", "pinnedComment") are written in Neutral Spanish, and every clip ALSO carries "en", the same five publication texts written natively in American English for an English-speaking audience (each clip is published in Spanish or in English; not a word-for-word translation, same rules as below: "hookBannerText" UPPERCASE max 55 characters, exactly 3 hashtags of EXACTLY TWO English words in CamelCase, "pinnedComment" starting with one emoji). ${properNamesRule('English')} JSON shape: {"clips":[{"title":"...","viralityScore":96,"viralityReason":"...","segments":[{"startSec":120.5,"endSec":138.2},{"startSec":146.0,"endSec":171.4}],"hookBannerText":"...","socialCaption":"...","hashtags":"#Uno #Dos #Tres","pinnedComment":"...","en":{"title":"...","hookBannerText":"...","socialCaption":"...","hashtags":"#WordOne #WordTwo #WordThree","pinnedComment":"..."}}]}. EVERY clip has its OWN publication text, written for that clip only, for a COLD VIEWER who has never seen the channel or the documentary and scrolls past in 2 seconds: every text must say WHERE and WHEN (or WHO) it happens and why it matters, never vague abstractions like "El lujo mortal" or "La gran paradoja", never pronouns or references that only make sense inside the documentary ("él", "esto", "la fortaleza" without naming it). "hookBannerText" is the on-screen title shown during the first 8 seconds (UPPERCASE, max 55 characters): it names the concrete place/era or protagonist AND the intrigue, e.g. "PARÍS, AÑO 1200: EL LUJO QUE ENVENENABA A LOS REYES". "title" is a clear headline for that clip (max 70 characters), also with place/era or protagonist, used only as the clip name and NEVER repeated inside the description. "socialCaption" is 2 or 3 short sentences in this order: (1) the context in one line (where, when, who, e.g. "En el París del año 1200, dentro de la fortaleza del Louvre…"), (2) the specific fact or revelation this clip shows, (3) an open question or curiosity gap about what the full documentary explains, so the viewer wants to watch it; it must not start with or contain the title, and it must NOT include links or invitations like "mira el video completo" or "enlace en la bio" (a fixed closing paragraph with that invitation is added automatically). "hashtags" holds EXACTLY 3 hashtags specific to that clip (no generic repeats across all clips, never more than 3, never fewer), and EVERY hashtag is made of EXACTLY TWO Spanish words joined in CamelCase with no spaces or accents (e.g. #HistoriaMedieval #EdadMedia #DatosCuriosos), never a single-word hashtag like #Historia or #Reels. "pinnedComment" is the comment the channel pins under that clip: 1 or 2 short sentences starting with one emoji, with a concrete, easy question about the clip's topic that makes people want to answer (an opinion, a choice, or "¿sabías que…?"), and nothing else: it must NOT mention YouTube, the channel, the full documentary or any link (the page adds that where it belongs); no hashtags, different for every clip.${styleRequest}${graphicsRequest} TIMESTAMPED TRANSCRIPT: ${formattedTranscript}`;
                  // A documentary's order goes to ITS Gemini chat (same conversation as its stages, so Gemini
                  // knows the documentary); other sources (MP4, YouTube link) use a new chat. The answer comes back
                  // to this screen (VIRAL_CLIPS_GEMINI_STAGE), never into a stage.
                  const geminiViralPayload = buildGeminiViralPayload(webPrompt, ctxDoc);
                  geminiViralOrderRef.current = { payload: geminiViralPayload, attempts: 1 };
                  dispatchViralGeminiOrder(geminiViralPayload);
                  setIsWaitingGeminiClips(true);
                  setActionToast(
                    '🌐 Enviado a Gemini Web. Cuando responda, los clips aparecerán aquí solos.'
                  );
                }}
                className="flex-1 py-2.5 px-3 rounded-xl bg-emerald-950/80 hover:bg-emerald-900 border border-emerald-500/40 text-emerald-300 font-bold text-xs cursor-pointer flex items-center justify-center gap-1.5 shrink-0 disabled:opacity-50 transition"
                title="Enviar la transcripción a tu pestaña abierta de Gemini Web (100% Gratis vía Extensión)"
              >
                <Globe className={`w-3.5 h-3.5 ${isWaitingGeminiClips ? 'animate-spin' : ''}`} />
                <span>{isWaitingGeminiClips ? 'Esperando a Gemini…' : 'Gemini Web (Gratis)'}</span>
              </button>
            </div>

          </div>
        </div>

        {/* The documentary's two trailers: each its script first (to review), then everything else in one go. Both
            panels stay mounted (a song or a montage under way in the hidden one keeps going); the tabs pick the one shown */}
        {sourceMode === 'doc' &&
          selectedDocId &&
          TRAILER_SLOTS.map((slot) => {
            const markId = viralTrailerMarkId(slot);
            const tabs = (
              <div className="flex items-center gap-1" role="tablist">
                {TRAILER_SLOTS.map((s) => {
                  // Trailer 2 is only there for the documentaries that already have one
                  if (s === 2 && trailerSlot !== 2 && trailer2ScriptDoc !== selectedDocId && trailerSummaries[2]?.docId !== selectedDocId && !(trailerRemoteMarks?.docId === selectedDocId && trailerRemoteMarks.marks[2])) return null;
                  const done = trailerSummaries[s]?.docId === selectedDocId ? trailerSummaries[s] : null;
                  const fallbackPub = !done && trailerRemoteMarks?.docId === selectedDocId ? trailerRemoteMarks.marks[s] : null;
                  const tabPublished = done ? done.published : Boolean(fallbackPub?.published);
                  const tabNetworks = done ? done.publishedNetworks : fallbackPub?.publishedNetworks;
                  return (
                    <button
                      key={s}
                      type="button"
                      role="tab"
                      aria-selected={trailerSlot === s}
                      onClick={() => chooseViralView(trailerViewOf(s))}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-bold ${
                        trailerSlot === s ? 'bg-amber-500/20 border-amber-400 text-amber-200' : 'bg-slate-950 border-slate-700 text-slate-400 hover:text-slate-200'
                      }`}
                      title={done ? `${done.title || 'Tráiler'} · ${done.durationSec}s` : 'Sin montar todavía'}
                    >
                      <span>
                        Tráiler {trailerNumber(s)}
                        {done ? ` · ${TRAILER_TEMPLATE_LABEL[done.template] || 'Épico'}` : TRAILER_TAB_NAME[s] ? ` · ${TRAILER_TAB_NAME[s]}` : ''}
                      </span>
                      {done?.saved && <ViralDownloadedBadge size="xs" title="Guardado en 07_Viral_Clips" />}
                      {tabPublished && (
                        <ViralPublishedIconsSummary
                          published={tabPublished}
                          publishedNetworks={tabNetworks}
                          size="xs"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            );
            return (
              <div key={slot} className={trailersView && trailerSlot === slot ? '' : 'hidden'}>
                <ViralTrailerPanel
                  docId={selectedDocId}
                  slot={slot}
                  slotTabs={tabs}
                  docTitle={String((documentaries.find((d) => d.id === selectedDocId) as any)?.title || '')}
                  api={viralApi}
                  media={viralMedia}
                  onAskGemini={(prompt) =>
                    dispatchViralGeminiOrder(buildGeminiViralPayload(prompt, documentaries.find((d) => d.id === selectedDocId) || null))
                  }
                  notify={setActionToast}
                  describe={(caption, hashtags, lang) => buildViralDescription(caption, hashtags, lang || 'es')}
                  pinned={(comment) => buildViralPinnedComment(comment)}
                  youtubeUrl={docYoutubeUrl}
                  onYoutubeUrl={setDocYoutubeUrl}
                  CopyButton={ViralCopyButton}
                  tapHereText={tapHereText}
                  tapHereTextEn={VIRAL_TAP_HERE_TEXTS_EN[tapHereIdx % VIRAL_TAP_HERE_TEXTS_EN.length] || VIRAL_TAP_HERE_TEXTS_EN[0]}
                  onOtherTapHere={() => setTapHereIdx(pickViralTapHereIndex())}
                  onScript={slot === 2 ? setTrailer2ScriptDoc : undefined}
                  onSummary={(summary) => setTrailerSummaries((prev) => ({ ...prev, [slot]: summary }))}
                  publishedMark={(() => {
                    const waiting = readViralPublishedQueue()[selectedDocId]?.[markId];
                    const remote = trailerRemoteMarks?.docId === selectedDocId ? trailerRemoteMarks.marks[slot] || null : null;
                    const mine: TrailerPublishedMark | null = waiting
                      ? (() => {
                          const nets = normalizePublishedNetworks(waiting.publishedNetworks);
                          const pub = Boolean(waiting.published) || nets.length > 0;
                          return {
                            published: pub,
                            publishedAt: pub ? waiting.publishedAt : undefined,
                            ...(pub && nets.length > 0 ? { publishedNetworks: nets } : {}),
                            at: Number(waiting.at) || 0,
                          };
                        })()
                      : null;
                    return mine && remote ? (mine.at >= remote.at ? mine : remote) : mine || remote;
                  })()}
                  onPublished={(mark) => {
                    // As with a clip: the mark waits on this device until the Mac has it, or GitHub with the Mac off
                    const docId = selectedDocId;
                    // A published trailer moves its documentary to the top of the list at once
                    reportViralTrailerPublished(docId, mark.published ? mark.at : 0, slot);
                    const q = readViralPublishedQueue();
                    q[docId] = { ...(q[docId] || {}), [markId]: mark };
                    writeViralPublishedQueue(q);
                    void sendViralPublishedMarkToMac(docId, markId, mark).then((ok) => {
                      if (ok) return dropViralPublishedFromQueue(docId, markId, mark.at);
                      void pushViralPublishedMarksToGitHub(docId, { [markId]: mark }).then((pushed) => {
                        if (pushed) dropViralPublishedFromQueue(docId, markId, mark.at);
                      });
                    });
                  }}
                />
              </div>
            );
          })}

        {/* STEP 3: WORKSPACE — VIRAL CLIPS LIST + 9:16 INTERACTIVE PLAYER + INSTAGRAM PUBLISHER (Viral Clips only) */}
        {trailersView ? null : viralClips.length > 0 && selectedClip ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            {/* LEFT 3 COLS: Ranked Viral Clips List */}
            {/* On a phone the list shows about three clips and scrolls for the rest */}
            <div
              ref={clipListBoxRef}
              className="relative order-[-2] lg:order-none lg:col-span-3 bg-[#14110d] border border-amber-500/25 rounded-2xl p-3 space-y-2 max-h-[372px] lg:max-h-[760px] overflow-y-auto overscroll-contain"
            >
              <div className="sticky -top-3 z-10 -mx-3 -mt-3 px-4 pt-3 pb-1 bg-[#14110d] flex items-center justify-between border-b border-slate-800">
                <span className="text-xs font-black text-amber-300 uppercase">
                  🏆 Clips Detectados ({viralClips.length})
                </span>
                {viralClipsOrigin(viralClips) === 'gemini' ? (
                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-900/70 text-emerald-300">Gemini</span>
                ) : (
                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">Análisis local</span>
                )}
                <span className="text-[10px] text-slate-400">Score Viral</span>
              </div>

              {/* The trailers have their own section (Tráileres) since 12/10/2026: no rows for them in this list */}
              {viralClips.map((clip, clipListIdx) => {
                const isSel = clip.id === selectedClip.id;
                return (
                  <div
                    key={clip.id}
                    data-viral-clip-selected={isSel ? '1' : undefined}
                    onClick={() => setSelectedClipId(clip.id)}
                    className={`p-3 rounded-xl border transition cursor-pointer space-y-1.5 ${
                      isSel
                        ? 'bg-amber-500/15 border-amber-400 shadow-lg shadow-amber-500/10'
                        : 'bg-slate-950/80 border-slate-800/90 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="text-xs font-black text-slate-100 leading-snug">
                          #{clipListIdx + 1} • {clip.originalVideo?.title || clip.title}
                        </div>
                        {/* Set by itself once the clip's MP4 has been saved (networks are marked by hand) */}
                        {((clip.originalVideo || clip.renderedReelUrl || clip.downloaded) || clip.published) && (
                          <div className="flex items-center gap-1 flex-wrap">
                            {clip.originalVideo && (
                              <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 text-[9px] font-black text-emerald-200">
                                🆕 Original
                              </span>
                            )}
                            {clip.originalVideo?.ofThisRecipe === false && (
                              <span
                                className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/40 text-[9px] font-black text-amber-200"
                                title="La receta cambió después de generar este video"
                              >
                                ⚠️ Receta anterior
                              </span>
                            )}
                            {(clip.originalVideo?.savedInDocFolder || clip.renderedReelUrl || clip.downloaded) && (
                              <ViralDownloadedBadge size="xs" title="Descargado en 07_Viral_Clips" />
                            )}
                            <ViralPublishedIconsSummary
                              published={clip.published}
                              publishedNetworks={clip.publishedNetworks}
                              size="xs"
                            />
                          </div>
                        )}
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded-lg text-xs font-black shrink-0 ${
                          clip.viralityScore >= 93
                            ? 'bg-emerald-500 text-slate-950'
                            : 'bg-amber-400 text-slate-950'
                        }`}
                      >
                        {clip.viralityScore}
                      </span>
                    </div>

                    <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono">
                      <span>
                        {clip.originalVideo && clip.originalVideo.durationSec > 0
                          ? `🎬 ${formatMMSS(clip.originalVideo.durationSec)} (${Math.round(clip.originalVideo.durationSec)}s)`
                          : `⏱ ${formatMMSS(clip.startSec)} → ${formatMMSS(clip.endSec)} (${clip.durationSec}s)`}
                      </span>
                      {(() => {
                        const cutCount = normalizeViralSegments(clip).length - 1;
                        return (
                          <span
                            className={`px-1.5 py-0.2 rounded font-sans font-bold ${
                              cutCount > 0
                                ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                                : 'bg-slate-800 text-slate-300'
                            }`}
                          >
                            {cutCount > 0 ? `✂ ${cutCount} ${cutCount === 1 ? 'corte' : 'cortes'}` : '▶ Continuo'}
                          </span>
                        );
                      })()}
                    </div>

                  </div>
                );
              })}
            </div>

            {/* CENTER 4 COLS: Interactive 9:16 Vertical Preview Player + Word-by-Word Karaoke Captions */}
            <div className="lg:col-span-4 bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 flex flex-col items-center space-y-3">
              <div className="w-full flex items-center justify-between gap-2 text-xs">
                <span className="font-black text-amber-300">
                  {selectedClip.originalVideo ? '📱 Visor 9:16 · Video Original' : '📱 Visor 9:16 en Vivo'}
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  {selectedClip.originalVideo?.ofThisRecipe === false && (
                    <span
                      className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/40 text-[10px] font-black text-amber-200"
                      title="La receta cambió después de generar este video"
                    >
                      ⚠️ Receta anterior
                    </span>
                  )}
                  {selectedClip.originalVideo && selectedClip.originalVideo.durationSec > 0 && (
                    <span className="font-mono text-[11px] font-bold text-emerald-300">
                      {formatMMSS(selectedClip.originalVideo.durationSec)} ({Math.round(selectedClip.originalVideo.durationSec)}s)
                    </span>
                  )}
                </div>
              </div>
              {selectedClip.originalVideo?.title && (
                <div className="w-full text-center text-xs font-black text-amber-100 leading-snug">
                  {selectedClip.originalVideo.title}
                </div>
              )}

              {/* 9:16 Vertical Frame */}
              <div
                ref={previewFrameRef}
                className="relative w-full max-w-[310px] aspect-[9/16] rounded-2xl overflow-hidden bg-black border-2 border-amber-500/40 shadow-2xl"
              >
                {selectedClip.originalVideo ? (
                  (() => {
                    const orig = selectedClip.originalVideo;
                    const origKey = `${selectedClip.id}|${orig.builtAt}|${orig.lightUrl || ''}|${orig.url}`;
                    const pState =
                      origPlayerState.key === origKey
                        ? origPlayerState
                        : { key: origKey, useFull: false, failed: false, retry: 0 };
                    const canServeOrig = !isRemoteViralDevice || Boolean(getViralServerOrigin());
                    const chosenRaw = !pState.useFull && orig.lightUrl ? orig.lightUrl : orig.url;
                    const origSrc = canServeOrig && !pState.failed ? viralMedia(chosenRaw) : '';
                    return origSrc ? (
                      <video
                        key={`${origSrc}#r${pState.retry}`}
                        controls
                        playsInline
                        preload="metadata"
                        src={origSrc}
                        onError={() => {
                          if (!pState.useFull && orig.lightUrl && orig.url && orig.lightUrl !== orig.url) {
                            setOrigPlayerState({ key: origKey, useFull: true, failed: false, retry: pState.retry });
                          } else {
                            setOrigPlayerState({ key: origKey, useFull: true, failed: true, retry: pState.retry });
                          }
                        }}
                        className="w-full h-full object-cover bg-black"
                      />
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center bg-gradient-to-b from-slate-900 via-slate-950 to-black space-y-2">
                        <Film className="w-10 h-10 text-emerald-400/70" />
                        <p className="text-xs font-bold text-emerald-200">{orig.title || selectedClip.title}</p>
                        <p className="text-[11px] text-slate-400">
                          {pState.failed
                            ? `No se pudo cargar el video original (${Math.round(orig.durationSec)}s). Verifica la conexión con la Mac.`
                            : `Video original listo (${Math.round(orig.durationSec)}s). Conecta con la Mac para reproducirlo aquí.`}
                        </p>
                        {pState.failed && (
                          <button
                            type="button"
                            onClick={() =>
                              setOrigPlayerState({ key: origKey, useFull: false, failed: false, retry: pState.retry + 1 })
                            }
                            className="px-3 py-1 rounded-lg bg-amber-500/20 border border-amber-400/40 text-[11px] font-bold text-amber-200 hover:bg-amber-500/30"
                          >
                            Reintentar
                          </button>
                        )}
                      </div>
                    );
                  })()
                ) : (
                  <>
                {/* Official logo: same size and place as in the documentary's 9:16 Reel */}
                {officialLogoDataUrl && look916 && !useMasterSource && (
                  <img
                    src={officialLogoDataUrl}
                    alt=""
                    className="absolute z-20 pointer-events-none h-auto"
                    style={{
                      left: `${look916.logoXPct}%`,
                      top: `${look916.logoYPct}%`,
                      width: `${look916.logoWPct}%`,
                      opacity: look916.logoOpacity,
                    }}
                  />
                )}
                {sourceVideoUrl || useMasterSource ? (
                  <>
                    {previewProxyPct !== null && (
                      <div className="absolute top-2 inset-x-2 z-30 px-2 py-1 rounded-lg bg-black/75 text-[10px] font-bold text-amber-200 text-center pointer-events-none">
                        ⚡ Preparando vista previa ligera (720p) {previewProxyPct}% — puede ir lenta hasta entonces
                      </div>
                    )}
                    {sourceMode === 'doc' && !useMasterSource && sourceVideoUrl && (
                      <div className="absolute bottom-2 inset-x-2 z-30 px-2 py-1 rounded-lg bg-black/80 text-[10px] font-bold text-amber-200 text-center pointer-events-none">
                        Vista provisional: es el video 16:9 ya exportado (trae sus propios subtítulos y título). El clip
                        guardado no los lleva; el 9:16 del editor se está preparando.
                      </div>
                    )}
                    {selectedClip.reframeMode === 'fit_blur' && !useMasterSource && (
                      <video
                        src={playerVideoSrc}
                        muted
                        playsInline
                        className="absolute inset-0 w-full h-full object-cover blur-xl brightness-50 scale-110 pointer-events-none"
                      />
                    )}
                    {useMasterSource && (
                      <canvas
                        ref={holdCanvasRef}
                        className="absolute top-0 left-0 z-[11] w-full h-full object-cover pointer-events-none"
                        style={{ visibility: 'hidden' }}
                      />
                    )}
                    <video
                      ref={videoRef}
                      src={playerVideoSrc}
                      onTimeUpdate={handleTimeUpdate}
                      onLoadedMetadata={(e) => {
                        sendPlayerDiag('loadedmetadata', e.currentTarget);
                        applyPlayerSpeed(e.currentTarget);
                        // Keep the place (on the clip's own timeline) when the player switches source or preview
                        seekClipTime(captionSec);
                        sendPlayerDiag('after-first-jump', e.currentTarget);
                        // Loaded again because its clock had stopped (watchStuckClock): it goes on playing
                        if (resumeAfterReloadRef.current) {
                          resumeAfterReloadRef.current = false;
                          e.currentTarget.play().catch(() => setIsPlaying(false));
                        }
                      }}
                      onError={(e) => sendPlayerDiag('error', e.currentTarget)}
                      onSeeked={(e) => {
                        sendPlayerDiag('seeked', e.currentTarget);
                        void applyClipCutsAt(e.currentTarget);
                        updateHoldCanvas(e.currentTarget);
                      }}
                      onLoadedData={(e) => void applyClipCutsAt(e.currentTarget)}
                      onCanPlay={(e) => void applyClipCutsAt(e.currentTarget)}
                      onPlaying={(e) => {
                        void applyClipCutsAt(e.currentTarget);
                        if (!clockAnchorRef.current && pendingSeekRef.current === null) anchorPlayerClock(e.currentTarget);
                      }}
                      onWaiting={() => anchorPlayerClock(null)}
                      onRateChange={(e) => anchorPlayerClock(e.currentTarget)}
                      onPlay={(e) => {
                        sendPlayerDiag('play', e.currentTarget);
                        applyPlayerSpeed(e.currentTarget);
                        setIsPlaying(true);
                      }}
                      onPause={(e) => {
                        sendPlayerDiag('pause', e.currentTarget);
                        anchorPlayerClock(null);
                        setIsPlaying(false);
                      }}
                      playsInline
                      className={`absolute top-0 left-0 z-10 w-full ${
                        useMasterSource
                          ? 'h-full object-cover'
                          : selectedClip.reframeMode === 'fit_blur'
                          ? 'h-full object-contain'
                          : 'object-cover'
                      }`}
                      style={
                        useMasterSource
                          ? // The clip's 9:16 stretch is already framed by the editor (and carries the logo)
                            { objectPosition: '50% 50%' }
                          : selectedClip.reframeMode === 'fit_blur'
                          ? {
                              objectPosition: '50% 50%',
                              // Same as the render: the documentary's own 16:9 subtitles (bottom 22% of the
                              // final video) are cut away, so they never show twice
                              clipPath: hasBurnedDocCaptions ? 'inset(0 0 41.1% 0)' : undefined,
                            }
                          : {
                              // Cover mode: the frame shows the top 78% of the picture when the final video
                              // carries burned-in 16:9 subtitles (exactly what the render keeps)
                              height: hasBurnedDocCaptions ? `${(100 / 0.78).toFixed(2)}%` : '100%',
                              objectPosition: `${selectedClip.focusX}% ${hasBurnedDocCaptions ? '0%' : '50%'}`,
                            }
                      }
                    />
                  </>
                ) : (
                  <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center bg-gradient-to-b from-slate-900 via-slate-950 to-black">
                    <Film className="w-10 h-10 text-amber-400/60 mb-2" />
                    <p className="text-xs font-bold text-amber-200">
                      Vista Previa de Captions Dinámicos
                    </p>
                    <p className="text-[11px] text-slate-400 mt-1">
                      Exporta primero el video en 06_Video_Final o sube un MP4 para ver el video de fondo.
                    </p>
                  </div>
                )}

                {/* The documentary's graphics that fall in this clip, each in its place between the title and
                    the captions (same places and moments as the saved clip) */}
                {clipGraphicsPlan.placed.length > 0 && (
                  <ViralGraphicsStage
                    placed={clipGraphicsPlan.placed}
                    design={viralGraphicsDesign}
                    frameH={previewFrameH}
                    clipSec={captionSec}
                    playing={isPlaying}
                    getClipSec={() => {
                      const vid = videoRef.current;
                      return vid ? toClipTime(playerTime(vid)) : captionSec;
                    }}
                  />
                )}

                {/* Poster title (big for 8 s, then small to the end) and the YouTube notice, as in the render:
                    the words come in, and later become the small line, with the design's own animations. */}
                {titleStyle === 'poster_gold' && posterTitle.timeline.big && (
                  <ViralTitleStage
                    bigLines={posterTitle.lines}
                    smallLines={posterTitle.smallLines}
                    frameW={posterTitle.frameW}
                    frameH={previewFrameH}
                    bigTopPx={posterTitle.bigTopPx}
                    smallTopPx={posterTitle.topPx}
                    docStyle={lookStyle}
                    timeline={posterTitle.timeline}
                    clipSec={captionSec}
                    playing={isPlaying}
                    getClipSec={() => {
                      const vid = videoRef.current;
                      return vid ? toClipTime(vid.currentTime) : captionSec;
                    }}
                  />
                )}
                {posterTitle.timeline.notices.length > 0 && (
                  <ViralPosterTitle
                    lines={[...VIRAL_NOTICE_LINES[selectedClipLang]]}
                    frameW={posterTitle.frameW}
                    frameH={previewFrameH}
                    maxTextWFrac={VIRAL_TITLE_LOOK.noticeTextWFrac}
                    maxFontHFrac={VIRAL_TITLE_LOOK.noticeFontHFrac}
                    topPx={(() => {
                      // The notice on screen now, or the next one to come, so it is already in place
                      const spans = posterTitle.timeline.notices;
                      let idx = spans.findIndex((sp) => captionSec < sp.endSec + 0.05);
                      if (idx < 0) idx = spans.length - 1;
                      return posterTitle.noticeTopsPx[idx] ?? posterTitle.noticeTopPx;
                    })()}
                    visible={posterTitle.timeline.notices.some(
                      (span) => captionSec >= span.startSec && captionSec < span.endSec + 0.05
                    )}
                    docStyle={lookStyle}
                  />
                )}

                {/* Yellow banner (first 8 seconds of the clip, same as the render) */}
                {titleStyle === 'yellow_box' &&
                  showHookBanner &&
                  selectedClip.hookBannerText &&
                  captionSec < 8 && (
                  <div
                    className="absolute inset-x-[13%] z-20 flex justify-center pointer-events-none"
                    // Same place as the render: under the logo (the box starts ~1.5% above the text)
                    style={{ top: `${Math.max(12, (look916?.hookBannerTopPct ?? 13.5) - 1.5)}%` }}
                  >
                    <div
                      className="px-3 py-1.5 rounded-xl bg-amber-400 text-slate-950 font-black text-[14px] leading-tight text-center uppercase tracking-wide shadow-lg border border-white/40"
                      style={{
                        fontFamily: "'Arial Black', Impact, 'Helvetica Neue', sans-serif",
                        // Extra-heavy title: a stroke in the text color thickens Arial Black (same as the render)
                        WebkitTextStroke: '0.9px #101010',
                        paintOrder: 'stroke fill',
                      }}
                    >
                      {selectedClip.hookBannerText}
                    </div>
                  </div>
                )}

                {/* Live Word-by-Word Karaoke Captions Overlay */}
                <div
                  className="absolute inset-x-3 z-20 flex justify-center pointer-events-none"
                  style={{ top: `${captionYPercent}%`, transform: 'translateY(-100%)' }}
                >
                  {captionsHiddenByGraphic || selectedClip?.captionsOff ? null : activeCaptionChunk && lookStyle && captionFontDef ? (
                    // The design's captions, as the exported clip draws them (ViralCaptionLine)
                    <ViralCaptionLine
                      chunk={activeCaptionChunk.chunk}
                      activeIdx={activeCaptionChunk.activeIdx}
                      style={lookStyle}
                      font={captionFontDef}
                      emBasePx={look916 ? look916.captionEmOfHeight * previewFrameH : 17}
                      fontSizeScale={fontSizeScale}
                    />
                  ) : activeCaptionChunk ? (
                    <div
                      className="px-3 py-1.5 text-center leading-tight flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5"
                      style={{
                        fontSize: `${(
                          (look916 ? look916.captionEmOfHeight * previewFrameH : 17) * fontSizeScale
                        ).toFixed(1)}px`,
                        fontWeight: 900,
                        fontFamily: "'Arial Black', Impact, 'Helvetica Neue', sans-serif",
                      }}
                    >
                      {activeCaptionChunk.chunk.map((w, idx) => {
                        const isActive = idx === activeCaptionChunk.activeIdx;
                        const activeClasses =
                          selectedClip.captionStyle === 'yellow_white'
                            ? 'text-white scale-110'
                            : selectedClip.captionStyle === 'hormozi_green'
                            ? 'text-emerald-400 scale-110'
                            : selectedClip.captionStyle === 'viral_box'
                            ? 'bg-sky-400 text-slate-950 px-1.5 rounded scale-105'
                            : selectedClip.captionStyle === 'huellas_cinema'
                            ? 'text-amber-300 scale-105'
                            : 'text-yellow-300 scale-110';
                        return (
                          <span
                            key={`${w.start}-${idx}`}
                            className={`uppercase transition-transform duration-75 drop-shadow-[0_2px_4px_rgba(0,0,0,0.95)] ${
                              isActive
                                ? activeClasses
                                : selectedClip.captionStyle === 'yellow_white'
                                ? 'text-[#ffe600]'
                                : 'text-white'
                            }`}
                          >
                            {w.word}
                          </span>
                        );
                      })}
                    </div>
                  ) : null /* Pausa de la voz: sin caption, igual que el render (antes volvían a salir las primeras palabras) */}
                </div>
                  </>
                )}

              </div>

              {/* Playback & Trim Bar (documentary-cut mode only; original video uses native <video controls>) */}
              <div className="w-full space-y-2">
                {!selectedClip.originalVideo && (
                  <>
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={togglePlayClip}
                    className="px-3.5 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs flex items-center gap-1.5 cursor-pointer"
                  >
                    {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                    <span>{isPlaying ? 'Pausar' : 'Reproducir Clip'}</span>
                  </button>
                  <span className="font-mono text-xs text-amber-300">
                    {/* Seconds as seen: at a faster speed the clip lasts less */}
                    {formatMMSS(Math.max(0, captionSec) / clipSpeed)} /{' '}
                    {formatMMSS((clipCuts ? clipCuts.totalDurSec : selectedClip.endSec - selectedClip.startSec) / clipSpeed)}
                  </span>
                </div>
                {/* Time bar: move through the clip */}
                <input
                  type="range"
                  min={0}
                  max={clipCuts ? clipCuts.totalDurSec : 0}
                  step={0.1}
                  value={Math.max(0, Math.min(clipCuts ? clipCuts.totalDurSec : 0, captionSec))}
                  onChange={(e) => seekClipTime(Number(e.target.value))}
                  className="w-full accent-amber-400 cursor-pointer"
                  aria-label="Posición dentro del clip"
                />
                  </>
                )}

                {/* Speed of all the documentary's clips (picture and voice; the voice keeps its pitch) */}
                {sourceMode === 'doc' && selectedDocId && (
                  <div className="bg-slate-950 border border-slate-800 rounded-xl p-2.5 space-y-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-[11px] font-bold text-slate-300">Velocidad de los clips de este documental:</span>
                      <div className="flex items-center rounded-lg overflow-hidden border border-slate-700" role="group" aria-label="Velocidad de los clips">
                        {VIRAL_CLIP_SPEEDS.map((s) => (
                          <button
                            key={s}
                            type="button"
                            aria-pressed={clipSpeed === s}
                            onClick={() => setClipSpeedForDoc(s)}
                            className={`px-2 py-1 text-[11px] font-extrabold cursor-pointer ${
                              clipSpeed === s ? 'bg-amber-500 text-slate-950' : 'bg-slate-900 text-amber-200 hover:bg-slate-800'
                            }`}
                          >
                            ×{String(s).replace('.', ',')}
                          </button>
                        ))}
                      </div>
                    </div>
                    <p className="text-[10px] text-slate-400">
                      {clipSpeed === 1
                        ? 'Imagen y voz a su velocidad normal. Si el narrador habla despacio, súbela: la voz no cambia de tono.'
                        : `Imagen, voz, subtítulos y gráficos van ×${String(clipSpeed).replace('.', ',')} más rápido, sin cambiar el tono de la voz; el título y el aviso de YouTube duran lo mismo en pantalla. Este clip: ${formatMMSS(
                            clipCuts ? clipCuts.totalDurSec : 0
                          )} → ${formatMMSS((clipCuts ? clipCuts.totalDurSec : 0) / clipSpeed)}. Vale para todos los clips de este documental (vuelve a guardar los que ya exportaste).`}
                    </p>
                  </div>
                )}

                {/* Reframe & Caption Controls */}
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-2.5 space-y-2 text-xs">
                  {sourceMode === 'doc' ? (
                    // A documentary's viral clips come straight from the editor's exporter: the framing is the editor's
                    <div className="text-[11px] text-slate-400">
                      <span className="font-bold text-slate-300">Encuadre 9:16:</span> el del Editor de Video (escena por
                      escena). Cada clip sale directo del editor: solo se exporta su tramo.
                    </div>
                  ) : (
                  <>
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[11px] font-bold text-slate-400">Encuadre 9:16:</span>
                    <div className="flex items-center gap-1">
                      {(
                        [
                          { id: 'center_fill', label: '🎯 Recorte 9:16' },
                          { id: 'fit_blur', label: '🖼️ Blur 16:9' },
                          { id: 'auto_pan', label: '↔️ Auto-Pan' },
                        ] as const
                      ).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => updateSelectedClip({ reframeMode: m.id })}
                          className={`px-2 py-0.5 rounded text-[10px] font-bold cursor-pointer ${
                            selectedClip.reframeMode === m.id
                              ? 'bg-amber-500 text-slate-950'
                              : 'bg-slate-900 text-slate-300'
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {selectedClip.reframeMode === 'center_fill' && (
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] text-slate-400 shrink-0">
                        Foco X ({selectedClip.focusX}%):
                      </span>
                      <input
                        type="range"
                        min={10}
                        max={90}
                        value={selectedClip.focusX}
                        onChange={(e) => updateSelectedClip({ focusX: Number(e.target.value) })}
                        className="w-full accent-amber-400"
                      />
                    </div>
                  )}
                  </>
                  )}

                  {lookStyle && (
                    <div className="text-[11px] text-slate-400 pt-1 border-t border-slate-800">
                      <span className="font-bold text-slate-300">Captions:</span> los del diseño de este documental (
                      {viralFontById(lookStyle.captionFont).label},{' '}
                      {(VIRAL_CAPTION_ANIMS.find((x) => x.id === lookStyle.captionAnimation)?.label || '').toLowerCase()}). Se
                      cambian en «Diseño de este documental».
                    </div>
                  )}
                  <div
                    className={`flex items-center justify-between gap-1 pt-1 border-t border-slate-800 ${lookStyle ? 'hidden' : ''}`}
                  >
                    <span className="text-[11px] font-bold text-slate-400">Estilo Captions:</span>
                    <div className="flex items-center gap-1 flex-wrap">
                      {(
                        [
                          { id: 'yellow_white', label: '🟡 Amarillo' },
                          { id: 'opus_gold', label: '⚡ Opus Gold' },
                          { id: 'hormozi_green', label: '💚 Hormozi' },
                          { id: 'viral_box', label: '🟦 Box' },
                          { id: 'huellas_cinema', label: '🎬 Huellas' },
                        ] as const
                      ).map((st) => (
                        <button
                          key={st.id}
                          type="button"
                          onClick={() => updateSelectedClip({ captionStyle: st.id })}
                          className={`px-2 py-0.5 rounded text-[10px] font-bold cursor-pointer ${
                            selectedClip.captionStyle === st.id
                              ? 'bg-amber-400 text-slate-950'
                              : 'bg-slate-900 text-slate-300'
                          }`}
                        >
                          {st.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2 pt-1">
                    <div>
                      <span className="block text-[10px] text-slate-400">Palabras/Línea</span>
                      <select
                        value={wordsPerLine}
                        onChange={(e) => setWordsPerLine(Number(e.target.value))}
                        className="w-full bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 text-[11px]"
                      >
                        <option value={1}>1 palabra</option>
                        <option value={2}>2 palabras</option>
                        <option value={3}>3 palabras (máximo)</option>
                      </select>
                    </div>
                    <div>
                      <span className="block text-[10px] text-slate-400">Tamaño Letra{sharedDocDesign ? ' (Etapa 12)' : ''}</span>
                      <select
                        value={fontSizeScale}
                        disabled={Boolean(sharedDocDesign)}
                        title={sharedDocDesign ? 'El tamaño de los subtítulos es parte del diseño del documental: cámbialo en la Etapa 12 «Diseño», parte Viral Clips' : undefined}
                        onChange={(e) => setFontSizeScale(Number(e.target.value))}
                        className="w-full bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 text-[11px]"
                      >
                        {VIRAL_CAPTION_SIZES.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <span className="block text-[10px] text-slate-400">Altura Y ({captionYPercent}%)</span>
                      <input
                        type="range"
                        min={35}
                        max={85}
                        value={captionYPercent}
                        onChange={(e) => setCaptionYPercent(Number(e.target.value))}
                        className="w-full accent-amber-400 mt-1"
                      />
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* RIGHT 5 COLS: Virality Score Breakdown + Social Copy + Render & Publish to Instagram (Reel) */}
            {/* On a phone this column dissolves into the page's single column, so its first panel can go
                right after the clip list, above the preview */}
            <div className="contents lg:block lg:col-span-5 lg:space-y-3.5">
              {/* Description, comments and "published" mark: first, it is what gets copied when posting */}
              <div className="order-[-1] lg:order-none bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 space-y-3 text-xs">
                {viralOffline && (
                  <p className="rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1.5 text-[11px] text-sky-200">
                    La Mac no responde: ves la copia guardada de los textos. Puedes copiarlos y marcar "Publicado";
                    la marca se guarda en GitHub y la Mac la recoge al encenderse. Los cambios de texto no se guardan.
                    La página sigue buscándola: al encenderla, los videos aparecen solos en uno o dos minutos.
                  </p>
                )}
                {/* Description: single box for all networks */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold text-slate-300">📝 Descripción (todas las redes):</span>
                    <ViralCopyButton
                      label="Copiar descripción"
                      getText={() => buildViralDescription(selectedClip.socialCaption, selectedClip.hashtags, selectedClipLang)}
                    />
                  </div>
                  <p className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2.5 text-xs text-slate-200 break-words whitespace-pre-line">
                    {buildViralDescription(selectedClip.socialCaption, selectedClip.hashtags, selectedClipLang)}
                  </p>
                </div>

                {/* Comment to pin under the post: single box for all networks */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold text-slate-300">📌 Comentario fijado (todas las redes):</span>
                    <ViralCopyButton
                      label="Copiar comentario"
                      disabled={!selectedClip.pinnedComment}
                      getText={() => buildViralPinnedComment(String(selectedClip.pinnedComment || ''))}
                    />
                  </div>
                  <p className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2.5 text-xs text-slate-200 break-words whitespace-pre-line">
                    {buildViralPinnedComment(String(selectedClip.pinnedComment || '')) || '—'}
                  </p>
                </div>

                {/* Documentary YouTube link (used for Stories link sticker; shared between clips and trailers) */}
                <div className="space-y-1">
                  <span className="text-[11px] font-bold text-slate-300 block">
                    🔗 Enlace del documental en YouTube (para Stories):
                  </span>
                  <div className="flex items-center gap-2">
                    <input
                      type="url"
                      inputMode="url"
                      value={docYoutubeUrl}
                      onChange={(e) => setDocYoutubeUrl(e.target.value)}
                      placeholder="https://youtu.be/…"
                      className="flex-1 min-w-0 bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-base sm:text-xs text-sky-300"
                    />
                    <ViralCopyButton
                      look="box"
                      label="📋 Copiar"
                      disabled={!docYoutubeUrl.trim()}
                      getText={() => docYoutubeUrl.trim()}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <button
                    type="button"
                    onClick={() => setEditViralTexts((v) => !v)}
                    className="text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
                  >
                    {editViralTexts ? '▾ Ocultar edición de textos' : '▸ Editar textos de este clip'}
                  </button>
                  {editViralTexts && (
                    <div className="space-y-1.5 rounded-xl border border-slate-800 p-2">
                      <span className="text-[11px] font-bold text-slate-300 block">Texto de la descripción:</span>
                      <textarea
                        rows={3}
                        value={selectedClip.socialCaption}
                        onChange={(e) => updateSelectedClip({ socialCaption: e.target.value })}
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2.5 text-xs text-slate-200 outline-none"
                      />
                      <span className="text-[11px] font-bold text-slate-300 block">
                        Hashtags ({VIRAL_HASHTAG_COUNT}): {limitHashtags(selectedClip.hashtags, VIRAL_HASHTAG_SAVED_MAX).split(' ').filter(Boolean).length}/{VIRAL_HASHTAG_COUNT}
                      </span>
                      <input
                        type="text"
                        value={selectedClip.hashtags}
                        onChange={(e) => updateSelectedClip({ hashtags: e.target.value })}
                        onFocus={(e) => {
                          e.currentTarget.dataset.before = e.currentTarget.value;
                        }}
                        onBlur={(e) => {
                          // Only a change made here is trimmed to 3: just looking at an older clip keeps its 5
                          if (e.currentTarget.value !== (e.currentTarget.dataset.before ?? '')) updateSelectedClip({ hashtags: limitHashtags(e.currentTarget.value) });
                        }}
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-1.5 text-xs text-sky-300 font-mono"
                      />
                      <span className="text-[11px] font-bold text-slate-300 block">Pregunta del comentario fijado:</span>
                      <textarea
                        rows={2}
                        value={selectedClip.pinnedComment || ''}
                        onChange={(e) => updateSelectedClip({ pinnedComment: e.target.value })}
                        placeholder="Pregunta para fijar como primer comentario"
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2.5 text-xs text-slate-200 outline-none"
                      />
                    </div>
                  )}
                </div>

                {/* Call to tap the link: every network */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold text-slate-300">👆 Texto del enlace:</span>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => setTapHereIdx(pickViralTapHereIndex())}
                        title="Cambiar por otro de los textos, al azar"
                        className="text-[11px] text-sky-300 hover:text-sky-200 flex items-center gap-1 cursor-pointer"
                      >
                        <RefreshCw className="w-3 h-3" />
                        <span>Otro texto</span>
                      </button>
                      <ViralCopyButton label="Copiar texto del enlace" getText={() => clipTapHereText} />
                    </div>
                  </div>
                  <p className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2.5 text-xs text-slate-300 break-words">
                    {clipTapHereText}
                  </p>
                </div>

                {/* Posted or not: marked by hand per network after publishing the clip; the date can be corrected */}
                {(() => {
                  const setPublished = (
                    isPublished: boolean,
                    publishedAt: string | undefined,
                    networks?: ViralSocialNetwork[]
                  ) => {
                    const at = Date.now();
                    const nets = normalizePublishedNetworks(networks);
                    const finalPublished = Boolean(isPublished) || nets.length > 0;
                    const finalNetworks = finalPublished && nets.length > 0 ? nets : undefined;
                    updateSelectedClip({
                      published: finalPublished,
                      publishedAt: finalPublished ? publishedAt : undefined,
                      publishedNetworks: finalNetworks,
                      publishedChangedAt: at,
                    });
                    // The mark waits on this device until the Mac has it (or GitHub, with the Mac off: every
                    // device sees it there and the Mac picks it up when it is back). It never depends on the
                    // page getting to save the whole list a moment later.
                    if (sourceMode === 'doc' && selectedDocId) {
                      const docId = selectedDocId;
                      const clipId = selectedClip.id;
                      const mark: ViralPublishedMark = {
                        published: finalPublished,
                        publishedAt: finalPublished ? publishedAt : undefined,
                        publishedNetworks: finalNetworks || [],
                        at,
                      };
                      const q = readViralPublishedQueue();
                      q[docId] = { ...(q[docId] || {}), [clipId]: mark };
                      writeViralPublishedQueue(q);
                      const toGitHub = () =>
                        void pushViralPublishedMarksToGitHub(docId, { [clipId]: mark }).then((ok) => {
                          if (ok) dropViralPublishedFromQueue(docId, clipId, at);
                        });
                      if (viralOffline) toGitHub();
                      else
                        void sendViralPublishedMarkToMac(docId, clipId, mark).then((ok) => {
                          if (ok) dropViralPublishedFromQueue(docId, clipId, at);
                          else toGitHub();
                        });
                    }
                  };
                  const togglePublishedNetwork = (net: ViralSocialNetwork) => {
                    const current = normalizePublishedNetworks(selectedClip.publishedNetworks);
                    const next = current.includes(net)
                      ? current.filter((n) => n !== net)
                      : normalizePublishedNetworks([...current, net]);
                    const isPub = next.length > 0;
                    setPublished(isPub, isPub ? selectedClip.publishedAt || new Date().toISOString() : undefined, next);
                  };
                  // The date field works in the device's own day (YYYY-MM-DD)
                  const dayValue = (() => {
                    const d = selectedClip.publishedAt ? new Date(selectedClip.publishedAt) : null;
                    if (!d || Number.isNaN(d.getTime())) return '';
                    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
                  })();
                  return (
                    <div className="flex items-center justify-between gap-2 pt-1 flex-wrap">
                      <span className="text-[11px] font-bold text-slate-300">📣 Estado de este clip:</span>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {(selectedClip.originalVideo?.savedInDocFolder || selectedClip.renderedReelUrl || selectedClip.downloaded) && (
                          <ViralDownloadedBadge size="sm" title="Descargado en 07_Viral_Clips" />
                        )}
                        {selectedClip.published && (
                          <input
                            type="date"
                            value={dayValue}
                            onChange={(e) => {
                              const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(e.target.value);
                              if (!m) return;
                              // Midday of that day here, so the day never slips with the time zone
                              const picked = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
                              setPublished(true, picked.toISOString(), selectedClip.publishedNetworks);
                            }}
                            className="bg-slate-950 border border-emerald-500/50 rounded-lg px-1.5 py-1 text-[11px] text-emerald-300 font-mono"
                            title="Fecha de publicación (se puede corregir)"
                          />
                        )}
                        <ViralPublishedNetworkPicker
                          published={selectedClip.published}
                          publishedNetworks={selectedClip.publishedNetworks}
                          onToggleNetwork={togglePublishedNetwork}
                          onClearLegacy={() => setPublished(false, undefined, [])}
                        />
                      </div>
                    </div>
                  );
                })()}
                {sourceMode === 'doc' && selectedDocId && selectedClip && !trailersView && (selectedClip.originalVideo || selectedClip.renderedReelUrl || selectedClip.downloaded) && (
                  <div className="pt-1">
                    <ViewerReviewCard
                      key={`vr-${selectedDocId}-${selectedClip.id}`}
                      kind="viral"
                      docId={selectedDocId}
                      pieceId={selectedClip.id}
                      title={selectedClip.originalVideo?.title || selectedClip.hookBannerText || selectedClip.title}
                      api={viralApi}
                      notify={setActionToast}
                      showDocToggle
                      compact
                    />
                  </div>
                )}
              </div>

              {/* Virality Score Card */}
              <div className="bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <span className="text-[10px] font-black uppercase tracking-wider text-emerald-400">
                      Análisis de Potencial Viral (Opus IA)
                    </span>
                    <input
                      type="text"
                      value={selectedClip.title}
                      onChange={(e) => updateSelectedClip({ title: e.target.value })}
                      className="w-full bg-transparent text-base font-black text-amber-200 outline-none border-b border-transparent focus:border-amber-500/40 mt-0.5"
                    />
                  </div>
                  <div className="px-3 py-1.5 rounded-2xl bg-gradient-to-br from-emerald-400 to-teal-500 text-slate-950 text-center shrink-0 shadow-lg">
                    <div className="text-lg font-black leading-none">
                      {selectedClip.viralityScore}
                    </div>
                    <div className="text-[9px] font-black uppercase">/ 100</div>
                  </div>
                </div>

                <div className="grid grid-cols-4 gap-2 text-center">
                  {[
                    { label: 'Hook (3s)', val: selectedClip.scoreBreakdown.hook },
                    { label: 'Retención', val: selectedClip.scoreBreakdown.retention },
                    { label: 'Emoción', val: selectedClip.scoreBreakdown.emotion },
                    { label: 'Cierre', val: selectedClip.scoreBreakdown.completeness },
                  ].map((item) => (
                    <div
                      key={item.label}
                      className="bg-slate-950 border border-slate-800 rounded-xl p-2"
                    >
                      <div className="text-xs font-black text-amber-300">{item.val}%</div>
                      <div className="text-[10px] text-slate-400">{item.label}</div>
                    </div>
                  ))}
                </div>

                <p className="text-xs text-slate-300 bg-slate-950/80 border border-slate-800/80 rounded-xl p-2.5 leading-relaxed">
                  💡 {selectedClip.viralityReason}
                </p>

                {/* Structure Mode & Fine Timing */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs pt-1">
                  <div className="bg-slate-950 border border-slate-800 rounded-xl p-2.5 space-y-1">
                    <span className="text-[10px] text-slate-400 font-bold block">
                      Tramos del Documental (en orden)
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {normalizeViralSegments(selectedClip).map((seg, i) => (
                        <span
                          key={i}
                          className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 font-mono text-[11px] text-amber-200"
                        >
                          {i > 0 ? '✂ ' : ''}
                          {formatMMSS(seg.startSec)}→{formatMMSS(seg.endSec)}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="bg-slate-950 border border-slate-800 rounded-xl p-2.5 space-y-1">
                    <span className="text-[10px] text-slate-400 font-bold block">
                      Ajuste Fino de Tiempos (Segundos)
                    </span>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        step="0.5"
                        value={selectedClip.startSec}
                        onChange={(e) =>
                          updateSelectedClip({ startSec: Math.max(0, Number(e.target.value)) })
                        }
                        className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs font-mono text-amber-200"
                      />
                      <span className="text-slate-500">→</span>
                      <input
                        type="number"
                        step="0.5"
                        value={selectedClip.endSec}
                        onChange={(e) =>
                          updateSelectedClip({
                            endSec: Math.max(selectedClip.startSec + 5, Number(e.target.value)),
                          })
                        }
                        className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs font-mono text-amber-200"
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* The documentary's design (Etapa 12, 12/13/2026): shown here, chosen in the Etapa 12 «Diseño» */}
              {sourceMode === 'doc' && (
                <div className="bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 space-y-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-amber-300">🎨 Diseño de este documental</span>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-900 border border-slate-700 text-slate-300 shrink-0">
                      {sharedDocDesign ? `${sharedDocDesign.source === 'gemini' ? 'Elegido por Gemini' : 'Ajustado a mano'}${sharedDocDesign.locked ? ' · 🔒' : ''}` : 'Sin diseño'}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400">
                    {sharedDocDesign
                      ? `Título en ${viralFontById(lookStyle.titleFont).label}, subtítulos en ${viralFontById(lookStyle.captionFont).label}. ${
                          VIRAL_TEXTURES.find((x) => x.id === lookStyle.texture)?.label || ''
                        } · ${VIRAL_TITLE_ANIMS.find((x) => x.id === lookStyle.titleAnimation)?.label || ''} · ${
                          VIRAL_CAPTION_ANIMS.find((x) => x.id === lookStyle.captionAnimation)?.label || ''
                        }.`
                      : 'Este documental todavía no tiene diseño: sus clips salen con texto blanco básico.'}
                  </p>
                  {sharedDocDesign?.reason && <p className="text-[11px] text-amber-100/80 italic">“{sharedDocDesign.reason}”</p>}
                  <p className="text-[11px] text-sky-200/80">
                    Es el mismo diseño del video 16:9 y de los tráileres: letras, colores y animaciones se eligen en la Etapa 12 «Diseño».
                  </p>
                  <button
                    type="button"
                    onClick={() => window.dispatchEvent(new CustomEvent('huellas-open-design-stage', { detail: { docId: selectedDocId } }))}
                    className="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 border border-amber-300 text-slate-950 font-bold text-[11px] cursor-pointer"
                  >
                    🎨 Abrir la Etapa 12 · Diseño
                  </button>
                </div>
              )}

              {/* Hook Banner, Caption & Hashtags */}
              <div className="bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 space-y-3 text-xs">
                <div className="flex items-center justify-between">
                  <label className="flex items-center gap-2 font-bold text-amber-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={showHookBanner}
                      onChange={(e) => setShowHookBanner(e.target.checked)}
                      className="accent-amber-400"
                    />
                    Título en pantalla
                  </label>
                  <select
                    value={titleStyle}
                    onChange={(e) => setTitleStyle(e.target.value === 'yellow_box' ? 'yellow_box' : 'poster_gold')}
                    className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-[11px] font-semibold text-amber-100"
                    title="Estilo del título en pantalla"
                  >
                    <option value="poster_gold">Póster dorado (grande 8 s y luego se encoge)</option>
                    <option value="yellow_box">Cartel amarillo (solo primeros 8 s)</option>
                  </select>
                </div>
                {showHookBanner && (
                  <input
                    type="text"
                    value={selectedClip.hookBannerText}
                    onChange={(e) => updateSelectedClip({ hookBannerText: e.target.value })}
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-1.5 text-xs font-black text-amber-200 uppercase"
                    placeholder="TEXTO GANCHO EN PANTALLA..."
                  />
                )}
                <label className="flex items-center gap-2 font-bold text-amber-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={showYoutubeNotice}
                    onChange={(e) => setShowYoutubeNotice(e.target.checked)}
                    className="accent-amber-400"
                  />
                  Aviso "FULL DOCUMENTARY · OUT NOW" / "DOCUMENTAL COMPLETO · YA DISPONIBLE" (últimos 5 s)
                </label>
                <label className="flex items-center gap-2 font-bold text-amber-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={showCover}
                    onChange={(e) => setShowCover(e.target.checked)}
                    className="accent-amber-400"
                  />
                  Portada con el título como último fotograma del clip
                </label>
                {coverWanted && (
                  <ViralCoverPicker
                    candidates={coverCandidates.candidates}
                    bestClipSec={coverCandidates.bestClipSec}
                    chosenClipSec={chosenCoverClipSec}
                    onChoose={(sec) =>
                      updateSelectedClip({
                        coverSec: sec,
                        coverDocSec:
                          typeof sec === 'number' && clipCuts && clipCuts.parts.length > 0
                            ? Number(viralClipTimeToSource(clipCuts, sec).sourceSec.toFixed(3))
                            : undefined,
                      })
                    }
                    titleLines={posterTitle.lines}
                    titleTopPct={look916?.hookBannerTopPct ?? 13.5}
                    loading={coverLoading}
                    docStyle={lookStyle}
                    logoXPct={look916?.logoXPct}
                    logoYPct={look916?.logoYPct}
                    logo={
                      officialLogoDataUrl && look916 && !useMasterSource
                        ? { url: officialLogoDataUrl, wPct: look916.logoWPct, opacity: look916.logoOpacity }
                        : null
                    }
                  />
                )}
                {showCover && titleStyle !== 'poster_gold' && (
                  <p className="text-[11px] text-slate-400 italic px-1">
                    La portada solo se añade con el título "Póster dorado".
                  </p>
                )}
                {/* Captions on or off for this clip (12/09/2026): the preview and the saved MP4 */}
                <label className="flex items-center gap-2 rounded-xl border border-slate-700/70 bg-slate-950/50 px-2.5 py-2 text-xs font-bold text-amber-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={!selectedClip.captionsOff}
                    onChange={(e) => updateSelectedClip({ captionsOff: !e.target.checked })}
                    className="accent-amber-400"
                  />
                  💬 Subtítulos en este clip
                  {selectedClip.captionsOff && <span className="font-normal text-slate-400">(apagados: el clip sale sin subtítulos)</span>}
                </label>
                {/* The documentary's graphics (dates, names, stamps...) that fall in this clip: all on by
                    default, one switch for the clip and one per graphic */}
                {sourceMode === 'doc' && viralGraphicsCfg.docId === selectedDocId && viralGraphicsCfg.list.length > 0 && (
                  <div className="rounded-xl border border-slate-700/70 bg-slate-950/50 p-2.5 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                      <label className="flex items-center gap-2 font-bold text-amber-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={!viralGraphicsCfg.off && !selectedClip.graphicsOff}
                          disabled={viralGraphicsCfg.off}
                          onChange={(e) => updateSelectedClip({ graphicsOff: !e.target.checked })}
                          className="accent-amber-400"
                        />
                        🗺️ Gráficos del documental en este clip
                      </label>
                      <label
                        className="flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer"
                        title="Deja sin gráficos todos los clips de este documental"
                      >
                        <input
                          type="checkbox"
                          checked={viralGraphicsCfg.off}
                          onChange={(e) => setDocGraphicsOff(e.target.checked)}
                          className="accent-slate-400"
                        />
                        Sin gráficos en todo el documental
                      </label>
                    </div>
                    {!viralGraphicsCfg.off && !selectedClip.graphicsOff && graphicsLocalized.missing.length > 0 && clipCuts && (() => {
                      const here = graphicsLocalized.missing.filter((g) => graphicTouchesClip(g, clipCuts.parts));
                      return here.length > 0 ? (
                        <p className="text-[11px] text-amber-200 bg-amber-950/40 border border-amber-700/50 rounded-lg px-2 py-1">
                          ⚠️ {here.length === 1 ? 'Un gráfico de este trozo no tiene' : `${here.length} gráficos de este trozo no tienen`} su texto en{' '}
                          {selectedClipLang === 'en' ? 'inglés' : 'español'} y no {here.length === 1 ? 'sale' : 'salen'} en el clip:{' '}
                          {here.map((g) => `«${graphicText(g).slice(0, 40)}»`).join(', ')}. Gemini los trae en el próximo pedido de clips.
                        </p>
                      ) : null;
                    })()}
                    {!viralGraphicsCfg.off &&
                      !selectedClip.graphicsOff &&
                      (clipGraphicsPlan.placed.length + clipGraphicsPlan.skipped.length === 0 ? (
                        <p className="text-[11px] text-slate-400 italic px-1">Este trozo del documental no tiene gráficos.</p>
                      ) : (
                        <ul className="space-y-1">
                          {[
                            ...clipGraphicsPlan.placed.map((p) => ({
                              g: p.graphic,
                              atSec: p.graphic.startSec as number | null,
                              sortSec: p.timelineSec,
                              reason: '' as string,
                            })),
                            ...clipGraphicsPlan.skipped.map((sk) => ({
                              g: sk.graphic,
                              atSec: null as number | null,
                              sortSec: sk.graphic.startSec,
                              reason: sk.reason as string,
                            })),
                          ]
                            .sort((a, b) => a.sortSec - b.sortSec)
                            .map((row) => {
                              const on = !row.reason;
                              // An archive credit always shows with its picture
                              const switchable = (on || row.reason === 'hidden') && row.g.kind !== 'source_credit';
                              return (
                                <li key={row.g.id} className="flex items-start gap-2 text-[11px] leading-snug">
                                  <input
                                    type="checkbox"
                                    checked={on}
                                    disabled={!switchable}
                                    onChange={(e) => {
                                      const hidden = new Set(selectedClip.hiddenGraphicIds || []);
                                      if (e.target.checked) hidden.delete(row.g.id);
                                      else hidden.add(row.g.id);
                                      updateSelectedClip({ hiddenGraphicIds: Array.from(hidden) });
                                    }}
                                    className="mt-0.5 accent-amber-400"
                                  />
                                  {row.atSec !== null ? (
                                    <button
                                      type="button"
                                      onClick={() => seekClipTime(Math.max(0, (row.atSec || 0) + 0.6))}
                                      className="shrink-0 font-mono text-amber-300 hover:text-amber-200 underline decoration-dotted"
                                      title="Ir a ese momento del clip"
                                    >
                                      {formatMMSS(row.atSec)}
                                    </button>
                                  ) : (
                                    <span className="shrink-0 font-mono text-slate-500">--:--</span>
                                  )}
                                  <span className={on ? 'text-slate-200' : 'text-slate-500'}>
                                    <span className="font-semibold">{DOC_GRAPHIC_KIND_LABEL[row.g.kind]}:</span>{' '}
                                    {graphicText(row.g).slice(0, 70)}
                                    {row.reason && row.reason !== 'hidden' && (
                                      <span className="italic">
                                        {' '}
                                        ({VIRAL_GRAPHIC_SKIP_LABEL[row.reason as keyof typeof VIRAL_GRAPHIC_SKIP_LABEL]})
                                      </span>
                                    )}
                                  </span>
                                </li>
                              );
                            })}
                        </ul>
                      ))}
                  </div>
                )}
              </div>

              {/* EXPORT TO 07_VIRAL_CLIPS */}
              <div className="bg-gradient-to-br from-[#19130e] to-slate-950 border border-amber-500/40 rounded-2xl p-4 space-y-3 shadow-xl">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black text-amber-300 uppercase">
                    3. Exportar MP4
                  </span>
                  {selectedClip.savedDocFolderPath && (
                    <span className="text-[10px] text-emerald-400 font-mono">
                      ✓ En 07_Viral_Clips
                    </span>
                  )}
                </div>

                {/* Local Render Buttons */}
                <div className="grid grid-cols-1 gap-2">
                  {(() => {
                    const clipNo = String(Math.max(1, viralClips.findIndex((c) => c.id === selectedClip.id) + 1)).padStart(2, '0');
                    const myJob = renderJobs.find(
                      (j) =>
                        j.clipId === selectedClip.id &&
                        (j.status === 'queued' || j.status === 'running' || j.status === 'waiting_master')
                    );
                    return (
                      <div className="flex items-stretch gap-2">
                      <button
                        type="button"
                        disabled={Boolean(myJob)}
                        onClick={() => handleRenderViralClip(selectedClip)}
                        className="flex-1 min-w-0 py-2.5 px-3 rounded-xl bg-teal-400 hover:bg-teal-300 text-slate-950 font-black text-xs cursor-pointer flex items-center justify-center gap-1.5 shadow disabled:opacity-50"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>
                          {myJob
                            ? myJob.status === 'waiting_master'
                              ? myJob.masterState === 'no_recipe'
                                ? `⏳ Clip ${clipNo}: abre el documental en el Editor (Mac)`
                                : `⚙️ Clip ${clipNo}: preparando su tramo 9:16${myJob.masterProgressPct ? ` ${myJob.masterProgressPct}%` : ''}...`
                              : myJob.status === 'queued'
                              ? `⏳ Clip ${clipNo} en cola...`
                              : `Guardando Clip ${clipNo}... ${myJob.progressPct}%`
                            : `💾 Guardar Clip ${clipNo}`}
                        </span>
                      </button>
                      {myJob && (
                        <button
                          type="button"
                          disabled={cancellingJobId === myJob.jobId}
                          onClick={() => void handleCancelViralRender(myJob)}
                          title={`Cancelar la exportación del Clip ${clipNo}`}
                          className="shrink-0 px-3 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-black text-xs cursor-pointer shadow disabled:opacity-50"
                        >
                          {cancellingJobId === myJob.jobId ? 'Cancelando…' : '⏹ Cancelar'}
                        </button>
                      )}
                      </div>
                    );
                  })()}

                  {/* Export status: every clip sent to the Mac's queue for this documentary */}
                  {renderJobs.length > 0 && (
                    <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-2 space-y-1.5">
                      <div className="text-[10px] font-black uppercase text-slate-400">Estado de las exportaciones</div>
                      {renderJobs.map((j) => (
                        <div key={j.jobId} className="text-[11px] space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-bold text-slate-200 truncate">
                              Clip {String(j.clipNumber).padStart(2, '0')}
                              {j.title ? ` · ${j.title}` : ''}
                            </span>
                            <span
                              className={`shrink-0 font-bold ${
                                j.status === 'done'
                                  ? 'text-emerald-400'
                                  : j.status === 'cancelled'
                                  ? 'text-slate-500'
                                  : j.status === 'error'
                                  ? 'text-rose-400'
                                  : j.status === 'running'
                                  ? 'text-amber-300'
                                  : 'text-slate-400'
                              }`}
                            >
                              {j.status === 'waiting_master'
                                ? j.masterState === 'no_recipe'
                                  ? '⏳ Falta abrir el documental en el Editor (Mac)'
                                  : j.masterState === 'downloading'
                                  ? `☁️ Bajando de iCloud (${j.masterDownloading || 0} archivos)`
                                  : j.masterState === 'building'
                                  ? `⚙️ Preparando su tramo 9:16${j.masterProgressPct ? ` (${j.masterProgressPct}%)` : ''}`
                                  : '⏳ En cola (tramo 9:16)'
                                : j.status === 'queued'
                                ? '⏳ En cola'
                                : j.status === 'running'
                                ? `⚙️ ${j.progressPct}% · ${formatMMSS(j.elapsedSec)}`
                                : j.status === 'done'
                                ? `✅ Guardado · ${formatMMSS(j.elapsedSec)}`
                                : j.status === 'cancelled'
                                ? '⏹ Cancelado'
                                : '⚠️ Error'}
                            </span>
                            {(j.status === 'queued' || j.status === 'running' || j.status === 'waiting_master') && (
                              <button
                                type="button"
                                disabled={cancellingJobId === j.jobId}
                                onClick={() => void handleCancelViralRender(j)}
                                title={`Cancelar la exportación del Clip ${String(j.clipNumber).padStart(2, '0')}`}
                                className="shrink-0 px-1.5 py-0.5 rounded border border-rose-500/50 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20 text-[10px] font-bold cursor-pointer disabled:opacity-50"
                              >
                                {cancellingJobId === j.jobId ? '…' : 'Cancelar'}
                              </button>
                            )}
                          </div>
                          {j.status === 'running' && (
                            <div className="h-1 rounded bg-slate-800 overflow-hidden">
                              <div className="h-full bg-amber-400 transition-all" style={{ width: `${j.progressPct}%` }} />
                            </div>
                          )}
                          {j.status === 'done' && j.fileName && (
                            <div className="text-[10px] text-slate-500 font-mono truncate" title={j.savedInDocFolderPath || j.fileName}>
                              {j.savedInDocFolderPath ? '07_Viral_Clips/' : ''}
                              {j.fileName}
                            </div>
                          )}
                          {j.status === 'error' && (
                            <div className="text-[10px] text-rose-300/80 truncate" title={j.error}>
                              {j.error.split('\n').filter(Boolean).slice(-1)[0] || 'Error al guardar el clip'}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="bg-[#14110d] border border-slate-800 rounded-2xl p-10 text-center space-y-3">
            <div className="w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center mx-auto text-2xl">
              ⚡
            </div>
            <h3 className="text-sm font-black text-amber-200">
              Listo para detectar tus mejores Clips Virales
            </h3>
            <p className="text-xs text-slate-400 max-w-xl mx-auto">
              Elige arriba uno de tus documentales de Huellas Master, sube cualquier video MP4 o pega un link de YouTube y pulsa{' '}
              <strong className="text-amber-300">
                &quot;Gemini Web (Gratis)&quot;
              </strong>
              .
            </p>
          </div>
        )}
          </>
        )}
      </div>
    </div>
  );
};
