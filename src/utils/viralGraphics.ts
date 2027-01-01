/**
 * Documentary graphics (date cards, name tags, stamps, theses, quotes...) inside a viral clip.
 *
 * A viral clip is made of pieces of the documentary with the long pauses shortened, and it carries its own
 * title at the top and its own captions at the bottom. This module decides, for one clip, which graphics of
 * the documentary are shown, at which second of the clip and how far each one is moved up or down so that it
 * sits in the free band between the title and the captions. The Viral Clips viewer and the exporter both call
 * it, so the saved clip shows what the viewer shows.
 *
 * Everything is expressed on the 9:16 canonical stage of the graphics (520 px high) and in fractions of the
 * frame height.
 */
import { properNamesRule } from './translationRules';
import {
  DOC_GRAPHICS_STAGE_HEIGHT,
  graphicShowsInAspect,
  isGraphicDrawable,
  layoutDateCard,
  layoutNameTag,
  nameTagMinTotalDurationSec,
  layoutQuoteCard,
  layoutSourceCredit,
  layoutStamp,
  layoutThesisCard,
  stageWidthFor,
  type DocGraphic,
  type DocGraphicMeasure,
  type TimedCaptionLike,
} from './docGraphics';

/** What is on screen besides the picture while the clip plays (fractions of the frame height). */
export interface ViralGraphicsFrame {
  totalDurSec: number;
  /** Bottom edge of what sits at the top during each span: the big title, the small one, the YouTube notice */
  topSpans: Array<{ startSec: number; endSec: number; bottomFrac: number }>;
  /** Top limit when nothing else is there (just under the logo) */
  topFrac: number;
  /** No graphic before this second (the big title's time, until it rises: 12/18/2026); archive credits excepted */
  graphicsFromSec?: number;
  /** Top and bottom edges of the captions */
  captionTopFrac: number;
  captionBottomFrac: number;
}

export interface ViralPlacedGraphic {
  /** The graphic on the clip's own timeline (second 0 = first frame of the clip) */
  graphic: DocGraphic;
  /** Vertical shift as a fraction of the frame height (positive = down) */
  dyFrac: number;
  /** Second of the documentary's timeline it comes from */
  timelineSec: number;
  /** Seconds it comes in after its words, waiting for the title above it to leave (0 = on its words) */
  lateSec: number;
}

export type ViralGraphicSkipReason = 'hidden' | 'outside' | 'ends_after' | 'no_room';

export interface ViralGraphicsPlan {
  placed: ViralPlacedGraphic[];
  /** Graphics of this stretch of the documentary that are not shown, and why */
  skipped: Array<{ graphic: DocGraphic; reason: ViralGraphicSkipReason }>;
  /** While a source quote is on screen the captions are hidden (clip seconds) */
  captionHideSpans: Array<{ startSec: number; endSec: number }>;
}

export interface ViralGraphicsPart {
  srcStart: number;
  srcEnd: number;
  dur: number;
  clipStart: number;
}

/** A graphic that starts this long before a piece (inside the pause that was cut) still enters with the piece. */
const START_LEAD_TOLERANCE_SEC = 0.6;
/** A graphic this far past the end of a piece (in the pause the clip took out) still belongs to its words */
const END_SNAP_SEC = 2;
/** …and is shown this long before that piece ends */
const END_SNAP_LEAD_SEC = 0.8;
/** Air left between a graphic and the title, the captions or another graphic (fraction of the frame height). */
const GAP_FRAC = 0.012;
/** Graphics that share the screen for less than this are not treated as being on screen together. */
const MIN_SHARED_SEC = 0.25;
/** Longest a graphic waits for the title above it to leave before it is given up. */
const MAX_LATE_SEC = 3;

/** Height of the caption line, as a fraction of the frame height (one line of the clip's captions). */
export function viralCaptionHeightFrac(captionEmOfHeight: number, fontSizeScale: number): number {
  const em = Number(captionEmOfHeight) > 0 ? Number(captionEmOfHeight) : 0.031;
  const scale = Number(fontSizeScale) > 0 ? Number(fontSizeScale) : 1;
  return Math.max(0.045, Math.min(0.16, em * scale * 2.3));
}

/** The documentary's subtitles as the graphics' time anchors read them. */
export function viralTranscriptAsCaptions(
  segments: Array<{ start: number; end: number; text: string; words?: Array<{ word: string; start: number }> }>
): TimedCaptionLike[] {
  const out: TimedCaptionLike[] = [];
  for (const s of Array.isArray(segments) ? segments : []) {
    const text = String(s?.text || '').trim();
    if (!text) continue;
    const count = text.split(/\s+/).filter(Boolean).length;
    const starts = Array.isArray(s.words) && s.words.length === count ? s.words.map((w) => Number(w.start)) : undefined;
    out.push({
      start: Number(s.start) || 0,
      end: Number(s.end) || 0,
      text,
      ...(starts && starts.every((n) => Number.isFinite(n)) ? { wordStarts: starts } : {}),
    });
  }
  return out;
}

export type ArchiveCreditSpec =
  | string
  | {
      text: string;
      /** Seconds from start of source clip where the real archive image starts (mixed AI + archive clip). */
      startOffsetSec?: number;
      /** Seconds from start of source clip where the real archive image ends (mixed archive + AI clip). */
      endOffsetSec?: number;
    };

function normalizeArchiveCreditSpec(raw: ArchiveCreditSpec | undefined): {
  text: string;
  startOffsetSec: number;
  endOffsetSec: number | null;
} | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const text = raw.trim();
    return text ? { text, startOffsetSec: 0, endOffsetSec: null } : null;
  }
  const text = String(raw.text || '').trim();
  if (!text) return null;
  const s = Number(raw.startOffsetSec);
  const e = Number(raw.endOffsetSec);
  return {
    text,
    startOffsetSec: Number.isFinite(s) && s > 0 ? s : 0,
    endOffsetSec: Number.isFinite(e) && e > 0 ? e : null,
  };
}

/**
 * The small credits of the real archive images ("Library of Congress · 1968"), one for every stretch of a
 * timeline where a scene with a real image in use is on screen (pieces of one split scene that follow each
 * other share one). Virtual, like the editor's: made from the scenes' times on every read, never saved.
 * `spans` are on the timeline the credits are for (the documentary's, or a trailer's); `creditByClip` holds
 * the on-screen text (and optional source-relative start/end offsets for mixed AI + archive clips like V36 #181).
 */
export function archiveCreditGraphics(
  spans: Array<{ clipNumber: number; start: number; end: number; trimStart?: number }>,
  creditByClip: Map<number, ArchiveCreditSpec>,
  opts: { insetSec?: number; minDurSec?: number; idPrefix?: string } = {}
): DocGraphic[] {
  const defaultInset = opts.insetSec ?? 0.4;
  const minDur = opts.minDurSec ?? 2;
  const prefix = opts.idPrefix ?? 'source-credit-clip-';
  const merged: Array<{ clipNumber: number; start: number; end: number; bounded: boolean }> = [];
  for (const sp of [...spans].sort((a, b) => a.start - b.start)) {
    const spec = normalizeArchiveCreditSpec(creditByClip.get(sp.clipNumber));
    if (!spec || !(sp.end > sp.start)) continue;
    // Clip each timeline piece to the source-relative archive sub-window [startOffsetSec, endOffsetSec]
    const clipDur = sp.end - sp.start;
    const srcStart = Number.isFinite(Number(sp.trimStart)) && Number(sp.trimStart) > 0 ? Number(sp.trimStart) : 0;
    const srcEnd = srcStart + clipDur;
    const winStart = Math.max(srcStart, spec.startOffsetSec);
    const winEnd = spec.endOffsetSec !== null ? Math.min(srcEnd, spec.endOffsetSec) : srcEnd;
    if (!(winEnd > winStart + 0.15)) continue;
    const effStart = sp.start + (winStart - srcStart);
    const effEnd = sp.start + (winEnd - srcStart);
    const bounded = spec.startOffsetSec > 0 || spec.endOffsetSec !== null;
    const last = merged[merged.length - 1];
    if (last && last.clipNumber === sp.clipNumber && Math.abs(effStart - last.end) < 0.05) {
      last.end = Math.max(last.end, effEnd);
      last.bounded = last.bounded || bounded;
    } else {
      merged.push({ clipNumber: sp.clipNumber, start: effStart, end: effEnd, bounded });
    }
  }
  const seen = new Map<number, number>();
  const out: DocGraphic[] = [];
  for (const sp of merged) {
    const spec = normalizeArchiveCreditSpec(creditByClip.get(sp.clipNumber));
    if (!spec) continue;
    const spanLen = sp.end - sp.start;
    const inset = sp.bounded ? Math.min(defaultInset, 0.25) : defaultInset;
    const maxAvail = Math.max(0, spanLen - 2 * inset);
    const startSec = sp.start + inset;
    const durationSec = sp.bounded
      ? Math.min(spanLen - inset, Math.max(0.5, maxAvail))
      : Math.max(minDur, maxAvail);
    if (!(durationSec > 0.4) || startSec >= sp.end) continue;
    const clampedDur = sp.bounded ? Math.min(durationSec, Math.max(0, sp.end - startSec)) : durationSec;
    if (!(clampedDur > 0.4)) continue;
    const n = (seen.get(sp.clipNumber) || 0) + 1;
    seen.set(sp.clipNumber, n);
    out.push({
      id: n === 1 ? `${prefix}${sp.clipNumber}` : `${prefix}${sp.clipNumber}-${n}`,
      kind: 'source_credit',
      startSec: Number(startSec.toFixed(2)),
      durationSec: Number(clampedDur.toFixed(2)),
      text: spec.text,
      clipNumber: sp.clipNumber,
    } as DocGraphic);
  }
  return out;
}

/** Where a graphic of the documentary falls on the clip, or why it does not. */
export function mapGraphicToClip(
  g: DocGraphic,
  parts: ViralGraphicsPart[],
  totalDurSec: number
): { startSec: number; durationSec: number } | { skip: 'outside' | 'ends_after' } {
  const gs = Number(g.startSec) || 0;
  if (g.kind === 'source_credit') {
    // An archive credit belongs to its picture, not to words: it shows for as long as the clip shows that
    // picture, also when the clip starts in the middle of it
    const ge = gs + Math.max(0, Number(g.durationSec) || 0);
    let startSec = -1;
    let endSec = -1;
    for (const p of parts) {
      const a = Math.max(gs, p.srcStart);
      const b = Math.min(ge, p.srcEnd);
      if (b - a <= 0.05) {
        if (startSec >= 0) break;
        continue;
      }
      if (startSec < 0) startSec = p.clipStart + (a - p.srcStart);
      endSec = p.clipStart + (b - p.srcStart);
    }
    if (startSec < 0) return { skip: 'outside' };
    endSec = Math.min(endSec, totalDurSec - 0.1);
    if (endSec - startSec < 1.2) return { skip: 'ends_after' };
    return { startSec: Number(startSec.toFixed(3)), durationSec: Number((endSec - startSec).toFixed(3)) };
  }
  const part = parts.find((p) => gs >= p.srcStart - START_LEAD_TOLERANCE_SEC && gs < p.srcEnd - 0.4);
  let startSec: number;
  if (part) startSec = part.clipStart + Math.max(0, gs - part.srcStart);
  else {
    // It falls on the last words of a piece or in the pause the clip took out right after them (a stamp that
    // lands as its sentence ends: «AIRE GÉLIDO», Reel 72, 12/09/2026): it shows over the end of that piece,
    // where those words are said, instead of being left out
    const prev = parts.filter((p) => gs >= p.srcEnd - 0.4 && gs <= p.srcEnd + END_SNAP_SEC).pop();
    if (!prev) return { skip: 'outside' };
    startSec = prev.clipStart + Math.max(0, prev.srcEnd - prev.srcStart - END_SNAP_LEAD_SEC);
  }
  const rawDur = Math.max(0.5, Number(g.durationSec) || 0);
  const nameTagMin = g.kind === 'name_tag' ? nameTagMinTotalDurationSec(g) : 0;
  const dur = g.kind === 'name_tag' ? Math.max(rawDur, nameTagMin) : rawDur;
  // It must stay long enough to be read before the clip ends (name_tag requires >= 4s still time)
  const room = totalDurSec - startSec - 0.2;
  const minDur = g.kind === 'name_tag' ? nameTagMin : Math.min(dur, Math.max(2.2, dur * 0.6));
  if (room < minDur) return { skip: 'ends_after' };
  return { startSec: Number(startSec.toFixed(3)), durationSec: Number(Math.min(dur, room).toFixed(3)) };
}

/** Whether the graphic belongs to this stretch of the documentary at all (it is listed under the clip). */
export function graphicTouchesClip(g: DocGraphic, parts: ViralGraphicsPart[]): boolean {
  const gs = Number(g.startSec) || 0;
  const ge = gs + (Number(g.durationSec) || 0);
  return parts.some((p) => ge > p.srcStart - START_LEAD_TOLERANCE_SEC && gs < p.srcEnd);
}

/**
 * Top and bottom of a graphic that can be moved (fractions of the frame height), or null for one tied to a
 * place of the picture (a route, a circle, a name tag whose red line points at someone): those stay put.
 */
function floatingBox(g: DocGraphic, measure: DocGraphicMeasure): { top: number; bottom: number } | null {
  const stageH = DOC_GRAPHICS_STAGE_HEIGHT;
  const stageW = stageWidthFor('9:16');
  const frac = (top: number, bottom: number) => ({ top: top / stageH, bottom: bottom / stageH });
  if (g.kind === 'date_card') {
    const L = layoutDateCard(g, stageW, stageH, measure);
    if (!L.rows.length) return null;
    let top = Infinity;
    let bottom = -Infinity;
    for (const r of L.rows) {
      top = Math.min(top, r.yCenter - r.fontPx * 0.62);
      bottom = Math.max(bottom, r.yCenter + r.fontPx * 0.62);
    }
    return frac(top, bottom);
  }
  if (g.kind === 'quote_card') {
    const L = layoutQuoteCard(g, stageW, stageH, measure);
    return frac(L.cy - L.h / 2 - 4, L.cy + L.h / 2 + 10);
  }
  if (g.kind === 'thesis_card') {
    const L = layoutThesisCard(g, stageW, stageH, measure);
    return frac(L.panel.y - 2, L.panel.y + L.panel.h + 2);
  }
  if (g.kind === 'stamp') {
    const L = layoutStamp(g, stageW, stageH, measure);
    const half = L.h / 2 + L.w * 0.08 + 6;
    return frac(L.cy - half, L.cy + half);
  }
  if (g.kind === 'name_tag') {
    if (g.target && (g.targetAspect || '16:9') === '9:16') return null;
    const L = layoutNameTag({ ...g, slot: undefined }, stageW, stageH, measure, '9:16');
    return frac(L.box.y - 3, L.box.y + L.box.h + 6);
  }
  if (g.kind === 'source_credit') {
    // Keeps its right-hand side; only moved up or down, just under the title
    const L = layoutSourceCredit(g, stageW, stageH, measure);
    return frac(L.box.y, L.box.y + L.box.h);
  }
  return null;
}

/** The place nearest to `desiredTop` inside the band where `h` fits without touching an obstacle. */
function placeInBand(
  desiredTop: number,
  h: number,
  bandTop: number,
  bandBottom: number,
  obstacles: Array<{ top: number; bottom: number }>
): number | null {
  const obs = obstacles
    .map((o) => ({ top: o.top - GAP_FRAC, bottom: o.bottom + GAP_FRAC }))
    .sort((a, b) => a.top - b.top);
  const free: Array<[number, number]> = [];
  let cur = bandTop;
  for (const o of obs) {
    if (o.bottom <= cur) continue;
    if (o.top > cur) free.push([cur, Math.min(o.top, bandBottom)]);
    cur = Math.max(cur, o.bottom);
    if (cur >= bandBottom) break;
  }
  if (cur < bandBottom) free.push([cur, bandBottom]);
  let best: number | null = null;
  let bestCost = Infinity;
  for (const [a, b] of free) {
    if (b - a < h - 1e-6) continue;
    const top = Math.max(a, Math.min(b - h, desiredTop));
    const cost = Math.abs(top - desiredTop);
    if (cost < bestCost) {
      bestCost = cost;
      best = top;
    }
  }
  return best;
}

export function planViralClipGraphics(input: {
  /** Graphics on the documentary's timeline, with their times already on the voice */
  graphics: DocGraphic[];
  parts: ViralGraphicsPart[];
  frame: ViralGraphicsFrame;
  measure: DocGraphicMeasure;
  /** Graphics the user switched off for this clip (an archive credit is never switched off) */
  hiddenIds?: string[];
  /** Graphics already on the clip (clip seconds, with their shift): the new ones keep clear of them */
  prePlaced?: Array<{ graphic: DocGraphic; dyFrac: number }>;
}): ViralGraphicsPlan {
  const plan: ViralGraphicsPlan = { placed: [], skipped: [], captionHideSpans: [] };
  const parts = (Array.isArray(input.parts) ? input.parts : []).filter((p) => p && p.dur > 0);
  const total = Number(input.frame?.totalDurSec) || 0;
  if (!parts.length || !(total > 0)) return plan;
  const hidden = new Set((input.hiddenIds || []).map(String));
  const frame = input.frame;
  const candidates = (Array.isArray(input.graphics) ? input.graphics : [])
    .filter((g) => g && graphicShowsInAspect(g, '9:16') && isGraphicDrawable(g) && graphicTouchesClip(g, parts))
    // The archive credits take their small place first, so they are never left without room
    .sort((a, b) => Number(b.kind === 'source_credit') - Number(a.kind === 'source_credit') || a.startSec - b.startSec);
  const placedBoxes: Array<{ start: number; end: number; top: number; bottom: number }> = [];
  for (const p of Array.isArray(input.prePlaced) ? input.prePlaced : []) {
    const box = p && p.graphic ? floatingBox(p.graphic, input.measure) : null;
    if (!box) continue;
    const start = Number(p.graphic.startSec) || 0;
    const dy = Number(p.dyFrac) || 0;
    placedBoxes.push({ start, end: start + (Number(p.graphic.durationSec) || 0), top: box.top + dy, bottom: box.bottom + dy });
  }
  for (const g of candidates) {
    if (hidden.has(String(g.id)) && g.kind !== 'source_credit') {
      plan.skipped.push({ graphic: g, reason: 'hidden' });
      continue;
    }
    const at = mapGraphicToClip(g, parts, total);
    if ('skip' in at) {
      plan.skipped.push({ graphic: g, reason: at.skip });
      continue;
    }
    // While the big title is on screen no graphic comes in (12/18/2026): it waits until the title has risen,
    // if enough of its time is left to read it. An archive credit keeps its time (the picture needs it).
    const titleFrom = g.kind === 'source_credit' ? 0 : Math.max(0, Number(frame.graphicsFromSec) || 0);
    const atStart = Math.max(at.startSec, titleFrom);
    const nameTagMin = g.kind === 'name_tag' ? nameTagMinTotalDurationSec(g) : 0;
    const rawAtEnd = at.startSec + at.durationSec;
    const atEnd =
      g.kind === 'name_tag' && atStart > at.startSec
        ? Math.min(total - 0.2, Math.max(rawAtEnd, atStart + nameTagMin))
        : rawAtEnd;
    const minNeededDur =
      g.kind === 'name_tag' ? nameTagMin : Math.min(at.durationSec, Math.max(2.2, at.durationSec * 0.6));
    if (atEnd - atStart < minNeededDur - 0.001) {
      plan.skipped.push({ graphic: g, reason: 'no_room' });
      continue;
    }
    const atDur = atEnd - atStart;
    // Its place among other name tags is worked out here, never taken from the documentary's layout
    const base = { ...(g as any) } as DocGraphic;
    if (base.kind === 'name_tag') delete (base as any).slot;
    const box = floatingBox({ ...(base as any), startSec: atStart, durationSec: atDur } as DocGraphic, input.measure);
    if (!box) {
      plan.placed.push({
        graphic: { ...(base as any), startSec: atStart, durationSec: atDur } as DocGraphic,
        dyFrac: 0,
        timelineSec: g.startSec,
        lateSec: Number((atStart - at.startSec).toFixed(3)),
      });
      continue;
    }
    const h = box.bottom - box.top;
    const tryAt = (start: number, end: number): number | null => {
      const shares = (s: number, e: number) => Math.min(end, e) - Math.max(start, s) > MIN_SHARED_SEC;
      let bandTop = Number(frame.topFrac) || 0;
      for (const sp of frame.topSpans || []) {
        if (shares(sp.startSec, sp.endSec)) bandTop = Math.max(bandTop, sp.bottomFrac);
      }
      bandTop += GAP_FRAC;
      // A source quote hides the captions while it is on screen, so it may use their place too
      const bandBottom = (base.kind === 'quote_card' ? frame.captionBottomFrac : frame.captionTopFrac) - GAP_FRAC;
      if (h > bandBottom - bandTop) return null;
      // Name tags sit as low as the captions allow; cards keep their own place unless something is there
      const desiredTop =
        base.kind === 'name_tag' ? Math.min(box.top, bandBottom - h) : Math.max(bandTop, Math.min(bandBottom - h, box.top));
      return placeInBand(desiredTop, h, bandTop, bandBottom, placedBoxes.filter((b) => shares(b.start, b.end)));
    };
    let start = atStart;
    const end = atEnd;
    let top = tryAt(start, end);
    if (top === null) {
      // Something above it (the big title, a notice) leaves within a few seconds: the graphic waits for it and
      // comes in as soon as the place is free, if enough of its time is left to read it
      const minDur = Math.min(atDur, Math.max(2.2, atDur * 0.6));
      const waits = (frame.topSpans || [])
        .map((sp) => sp.endSec)
        .filter((e) => e > start && e - start <= MAX_LATE_SEC && end - e >= minDur)
        .sort((x, y) => x - y);
      for (const e of waits) {
        const t = tryAt(e, end);
        if (t !== null) {
          top = t;
          start = e;
          break;
        }
      }
    }
    if (top === null) {
      plan.skipped.push({ graphic: g, reason: 'no_room' });
      continue;
    }
    const lateSec = Number((start - at.startSec).toFixed(3));
    const onClip = { ...(base as any), startSec: Number(start.toFixed(3)), durationSec: Number((end - start).toFixed(3)) } as DocGraphic;
    placedBoxes.push({ start, end, top, bottom: top + h });
    plan.placed.push({ graphic: onClip, dyFrac: Number((top - box.top).toFixed(4)), timelineSec: g.startSec, lateSec });
    if (onClip.kind === 'quote_card') plan.captionHideSpans.push({ startSec: start, endSec: end });
  }
  return plan;
}

/** Texts of a graphic in another language (only the fields that change), by graphic id. */
export type ViralGraphicTextsById = Record<string, Partial<Record<string, string>>>;

/** Whether a graphic shows words that belong to one language (a credit or a circle shows none). */
export function graphicHasLanguageText(g: DocGraphic): boolean {
  if (g.kind === 'date_card' || g.kind === 'quote_card' || g.kind === 'thesis_card' || g.kind === 'stamp') return true;
  if (g.kind === 'name_tag') return Boolean(String(g.role || '').trim());
  if (g.kind === 'route_map') return Boolean(String(g.label || '').trim());
  return false;
}

/**
 * The graphics of a clip in the documentary's other language (12/09/2026): each one with words takes that
 * language's texts; one with no texts in that language yet is left out (never Spanish words in an English
 * clip) and listed in `missing`. The quote's source goes without the Spanish «Fuente:» label.
 */
export function localizeViralGraphics(
  graphics: DocGraphic[],
  texts: ViralGraphicTextsById | null | undefined,
  lang: 'es' | 'en'
): { graphics: DocGraphic[]; missing: DocGraphic[] } {
  const out: DocGraphic[] = [];
  const missing: DocGraphic[] = [];
  for (const g of graphics) {
    if (!graphicHasLanguageText(g)) {
      out.push(g);
      continue;
    }
    const t = texts?.[g.id];
    const has = (k: string) => typeof t?.[k] === 'string' && String(t[k]).trim() !== '';
    const ok =
      !!t &&
      (g.kind === 'date_card'
        ? has('line1')
        : g.kind === 'quote_card'
          ? has('quote')
          : g.kind === 'thesis_card'
            ? has('oldText') && has('newText')
            : g.kind === 'stamp'
              ? has('text')
              : g.kind === 'name_tag'
                ? has('role')
                : has('label'));
    if (!ok) {
      missing.push(g);
      continue;
    }
    const next: any = { ...g };
    for (const [k, v] of Object.entries(t || {})) if (typeof v === 'string' && v.trim()) next[k] = v.trim();
    if (g.kind === 'date_card' && !has('line2')) delete next.line2;
    if (g.kind === 'quote_card') {
      if (!has('highlight')) delete next.highlight;
      if (!g.plainSource && next.source) next.source = lang === 'en' ? `Source: ${next.source}` : `Fuente: ${next.source}`;
      next.plainSource = true;
    }
    out.push(next as DocGraphic);
  }
  return { graphics: out, missing };
}

/** The fields of a graphic that hold words of one language (the ones a translation gives). */
const LANG_FIELDS: Partial<Record<DocGraphic['kind'], string[]>> = {
  date_card: ['line1', 'line2'],
  quote_card: ['quote', 'highlight', 'source'],
  thesis_card: ['oldText', 'newText'],
  stamp: ['text'],
  name_tag: ['role'],
  route_map: ['label'],
};

/**
 * The part of the Viral Clips order to Gemini that asks for the graphics' texts in the other language
 * (12/09/2026: the graphics come with their version for the clips, no button). Empty when none is missing.
 * `narrationNear` gives, when the other language's track is at hand, its sentences around each graphic, so
 * Gemini can copy the words the graphic enters on.
 */
export function buildViralGraphicsTranslationRequest(
  missing: DocGraphic[],
  lang: 'es' | 'en',
  narrationNear?: (g: DocGraphic) => string
): string {
  if (!missing.length) return '';
  const langName = lang === 'en' ? 'American English' : 'Neutral Spanish';
  const items = missing.slice(0, 150).map((g) => {
    const item: Record<string, string> = { id: g.id, kind: g.kind };
    for (const k of LANG_FIELDS[g.kind] || []) {
      const v = String((g as any)[k] || '').trim();
      if (v) item[k] = v;
    }
    if ((g as any).anchorSpoken) item.spokenOn = String((g as any).anchorSpoken);
    const near = narrationNear ? narrationNear(g).trim() : '';
    if (near) item.narrationInTarget = near;
    return item;
  });
  return ` ON-SCREEN GRAPHICS OF THE DOCUMENTARY: the clips are also published in ${langName}, and these graphics appear inside them, so ALSO add at the top level of the same JSON object the key "graphicsText": { "<id>": { the same fields written in ${langName} } } with one entry for EVERY graphic listed below. Keep the meaning, the length and the tone; keep ALL CAPS where the original is in caps. date_card: "line1" in that language's date style (${
    lang === 'en' ? '"Año 1637" -> "Year 1637", "16 de julio de 1561" -> "July 16, 1561"' : '"Year 1637" -> "Año 1637", "July 16, 1561" -> "16 de julio de 1561"'
  }) and "line2" if present (place names in their usual form in that language). stamp: "text" (short). thesis_card: "oldText" and "newText". quote_card: "quote" (faithful translation of the historical quote), "highlight" only if present (an exact piece of your translated quote) and "source" (author, translated title of the work, year). name_tag: "role" only, index-card style "Role, Place" with no articles (the name is never translated). route_map: "label". When an item has "narrationInTarget", also give "anchorSpoken": 2 to 7 consecutive words copied EXACTLY from it that say what "spokenOn" says (omit it when there are none). ${properNamesRule(langName)} GRAPHICS: ${JSON.stringify(items)}`;
}

/** The graphics' texts in Gemini's answer, kept only for known graphics and their own fields. */
export function readViralGraphicsTranslation(raw: any, graphics: DocGraphic[]): ViralGraphicTextsById {
  const out: ViralGraphicTextsById = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const g of graphics) {
    const t = raw[g.id];
    if (!t || typeof t !== 'object') continue;
    const f: Record<string, string> = {};
    for (const k of [...(LANG_FIELDS[g.kind] || []), 'anchorSpoken']) {
      const v = typeof t[k] === 'string' ? t[k].trim() : '';
      if (v) f[k] = v.slice(0, 400);
    }
    if (g.kind === 'quote_card' && f.highlight && f.quote && !f.quote.includes(f.highlight)) delete f.highlight;
    if (Object.keys(f).some((k) => k !== 'anchorSpoken')) out[g.id] = f;
  }
  return out;
}

export const VIRAL_GRAPHIC_SKIP_LABEL: Record<ViralGraphicSkipReason, string> = {
  hidden: 'apagado',
  outside: 'cae en un trozo que el clip salta',
  ends_after: 'no le da tiempo antes del final',
  no_room: 'no cabe entre el título y los subtítulos',
};
