/**
 * Documentary graphics layer: date / place cards, source quote cards and animated routes over a map.
 *
 * One module, two painters. The editor viewer draws these graphics as SVG on its canonical 520-px-high
 * stage, and the exporter turns the very same layout into libass vector events (server/docGraphicsAss.ts).
 * Everything here is expressed in STAGE pixels (stage height = 520) and TIMELINE seconds, so both
 * painters agree on where every letter, highlight and dash is and on the moment it appears.
 */

import type { DocGraphicsMotion } from './docGraphicsDesign';
// The channel's slogan on a card is always the official one of its language, whatever the graphic was written with
// (12/25/2026: a closing card copied from the English .srt read «leaves a mark»). Done here, so that the page, the
// export, the sounds and the viral clips all paint the same.
import { isOnlySlogan, officialSloganOnCard } from './officialSlogan';

export const DOC_GRAPHICS_STAGE_HEIGHT = 520;

export type DocGraphicKind =
  | 'date_card'
  | 'quote_card'
  | 'route_map'
  | 'circle_mark'
  | 'name_tag'
  | 'thesis_card'
  | 'stamp'
  | 'source_credit';

export interface DocGraphicBase {
  id: string;
  kind: DocGraphicKind;
  /** Timeline second at which the graphic starts (same clock as the editor playhead). */
  startSec: number;
  durationSec: number;
  /** Last time (ms) this graphic was created or changed: between two copies of the same graphic, the newer one wins. */
  editedAt?: number;
  /**
   * Where the graphic is drawn instead of its own place because another graphic is on screen there at the same
   * time (worked out by placeOverlappingGraphics, never saved).
   */
  placed?: { position?: 'center' | 'lower_left'; side?: 'left' | 'right' | 'center'; xPct?: number; yPct?: number };
}

export interface DateCardGraphic extends DocGraphicBase {
  kind: 'date_card';
  /** Big line, typed letter by letter (e.g. "29 DE SEPTIEMBRE DE 1513"). */
  line1: string;
  /** Small gold line under it (e.g. "DARIÉN, PANAMÁ"). */
  line2?: string;
  position?: 'center' | 'lower_left';
  /** Words of the narration it was created from: its time follows them (removed when set by hand). */
  anchorSpoken?: string;
}

export interface QuoteCardGraphic extends DocGraphicBase {
  kind: 'quote_card';
  /** Exact quote from a primary source. */
  quote: string;
  /** Part of the quote that gets the marker highlight (empty = the whole quote). */
  highlight?: string;
  /** Who wrote it and where: "Bartolomé de las Casas, Historia de las Indias, 1527". */
  source: string;
  /**
   * Show the source as it is, without the Spanish "Fuente:" label (new documentaries: "Name, year" reads the
   * same in every language).
   */
  plainSource?: boolean;
  side?: 'left' | 'right' | 'center';
  /** Height of the card's centre, percent of the frame (default 45; 42 in 9:16): lower it to clear a face. */
  yPct?: number;
  /** Words of the narration it was created from: its time follows them (removed when set by hand). */
  anchorSpoken?: string;
}

export interface RoutePoint {
  xPct: number;
  yPct: number;
}

export type RouteIcon = 'ship' | 'arrow' | 'dot';

export interface RouteMapGraphic extends DocGraphicBase {
  kind: 'route_map';
  /** Points are a percentage of the frame of this format; the route is only drawn in that format. */
  aspect: '16:9' | '9:16';
  points: RoutePoint[];
  icon?: RouteIcon;
  /** Place name shown at the end of the route. */
  label?: string;
  /** Place name shown at the start of the route (optional; shown with the start dot). */
  startLabel?: string;
  /** Seconds the line takes to draw (default: from its length). */
  drawSec?: number;
  /** Places of the journey (from the Stage 8 [Route: ...] tag) and the ROUTE_MAP clip it belongs to. */
  places?: string[];
  clipNumber?: number;
  /** Created by itself: its times follow its map clip on the timeline (false once set by hand). */
  anchorClip?: boolean;
}

/**
 * What the editor already created on its own, so a graphic the user deleted does not come back:
 * the narration text the dates were taken from, the quotes placed and the route clips handled.
 */
export interface DocGraphicsAutoState {
  /** True: the page creates no graphics by itself in this documentary (its graphics were written by hand). */
  off?: boolean;
  datesSig?: string;
  quoteKeys?: string[];
  routeClips?: number[];
  /** Map clips whose route Gemini Web placed, as "clipNumber|video file" (a new video of the map is placed again). */
  routeFiles?: string[];
  /** Name / thesis / stamp moments from Stage 8 already placed (key: kind|spoken words). */
  screenKeys?: string[];
  /** Opción C: the date and place card of the opening sentence was already made (deleted, it does not come back). */
  openingDateCard?: boolean;
  /** Graphics deleted on purpose, as "id|ms deleted": an older copy of the documentary cannot bring them back. */
  deletedIds?: string[];
}

/**
 * Most date cards the narration search places in a documentary: one every two minutes of voice, never fewer
 * than 10 (a fixed 10 left the second half of a long documentary without dates).
 */
export function maxAutoDateCards(voiceSeconds: number): number {
  return Math.max(10, Math.round((Number(voiceSeconds) || 0) / 120));
}

/**
 * Most people the on-screen graphics plan names in a documentary: one every three minutes of narration, never
 * fewer than 8 (a fixed 8 left most of the people of a long documentary without their name card).
 */
export function maxScreenNames(narrationSeconds: number): number {
  return Math.max(8, Math.round((Number(narrationSeconds) || 0) / 180));
}

/** Short fingerprint of a text (dates are searched again only when the narration text changes). */
export function textSignature(text: string): string {
  let h = 5381;
  const t = String(text || '');
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0;
  return `${t.length}:${(h >>> 0).toString(36)}`;
}

export function quoteKey(quote: string): string {
  return String(quote || '')
    .toLocaleLowerCase('es-ES')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9ñ]+/g, ' ')
    .trim()
    .slice(0, 80);
}

/** Red circle drawn by hand around something in the picture. */
export interface CircleMarkGraphic extends DocGraphicBase {
  kind: 'circle_mark';
  /** Format the position was marked in (the circle only shows there). */
  aspect: '16:9' | '9:16';
  xPct: number;
  yPct: number;
  /** Radius as a percentage of the frame height. */
  rPct: number;
  anchorSpoken?: string;
}

/** Black tape label with a typewritten name (and role); optional red line to the person. */
export interface NameTagGraphic extends DocGraphicBase {
  kind: 'name_tag';
  name: string;
  role?: string;
  /**
   * Trade icon drawn before the name (documentaries created after the language selector use name + icon
   * instead of a written role, so the tag reads the same in every language).
   */
  icon?: TradeIcon;
  /** Point the red line goes to, marked in `targetAspect` (no line in the other format). */
  target?: RoutePoint | null;
  targetAspect?: '16:9' | '9:16';
  anchorSpoken?: string;
  /**
   * Where the tag sits while other name tags are on screen (worked out by assignNameTagSlots, never saved):
   * the side of the frame, how many tags are stacked under it on that side, and its place when the format
   * has a single column (9:16).
   */
  slot?: { side: 'left' | 'right'; level: number; column: number };
}

/** The old idea, struck out in red, and what really happened under it. */
export interface ThesisCardGraphic extends DocGraphicBase {
  kind: 'thesis_card';
  oldText: string;
  newText: string;
  anchorSpoken?: string;
}

/** Red rubber stamp ("DENEGADO") that lands with a bounce and a shake. */
export interface StampGraphic extends DocGraphicBase {
  kind: 'stamp';
  text: string;
  xPct?: number;
  yPct?: number;
  anchorSpoken?: string;
}

/**
 * Small neutral credit of a real archive image ("Library of Congress · 1931") in a top corner while its clip is
 * on screen. The editor makes these from the clips on every read (never saved in the documentary); the export
 * receives them with the other graphics.
 */
export interface SourceCreditGraphic extends DocGraphicBase {
  kind: 'source_credit';
  text: string;
  /** Clip whose archive image it credits. */
  clipNumber?: number;
}

export type DocGraphic =
  | DateCardGraphic
  | QuoteCardGraphic
  | RouteMapGraphic
  | CircleMarkGraphic
  | NameTagGraphic
  | ThesisCardGraphic
  | StampGraphic
  | SourceCreditGraphic;

export const DOC_GRAPHIC_FADE_IN_SEC = 0.35;
export const DOC_GRAPHIC_FADE_OUT_SEC = 0.45;
export const NAME_TAG_MIN_STILL_SEC = 4.0;

/** Entry (0.15s lead + name typewriter + role fade) and exit durations for a name_tag. */
export function nameTagEntryExitSec(g: { name?: string; role?: string }): { entrySec: number; exitSec: number } {
  const nameText = upperEs(String(g?.name || '')).trim();
  const chars = Array.from(nameText).length;
  const typeSpan = chars > 1 ? Math.min(TYPE_MAX_TOTAL_SEC, (chars - 1) * TYPE_STEP_SEC) : 0;
  const typedEnd = 0.15 + typeSpan;
  const hasRole = Boolean(String(g?.role || '').trim());
  const entrySec = Number(Math.max(DOC_GRAPHIC_FADE_IN_SEC, typedEnd + (hasRole ? 0.4 : 0)).toFixed(3));
  return { entrySec, exitSec: DOC_GRAPHIC_FADE_OUT_SEC };
}

/** Minimum total duration so a name_tag stays still and complete on screen for at least `minStillSec` (default 4.0s).
 * Always rounds UP to the next tenth of a second (Skeptic R1 #3: never rounds below 4.0s still time). */
export function nameTagMinTotalDurationSec(
  g: { name?: string; role?: string },
  minStillSec = NAME_TAG_MIN_STILL_SEC
): number {
  const { entrySec, exitSec } = nameTagEntryExitSec(g);
  return Math.ceil((entrySec + Math.max(0, minStillSec) + exitSec) * 10 - 1e-9) / 10;
}

/** Seconds the name_tag remains completely still and legible (total duration minus entry animation and fade-out). */
export function nameTagStillDurationSec(g: { name?: string; role?: string; durationSec?: number }): number {
  const { entrySec, exitSec } = nameTagEntryExitSec(g);
  return Number(Math.max(0, (Number(g?.durationSec) || 0) - entrySec - exitSec).toFixed(2));
}

export const DOC_GRAPHIC_DEFAULT_DURATION: Record<DocGraphicKind, number> = {
  date_card: 6,
  quote_card: 8,
  route_map: 7,
  circle_mark: 5,
  name_tag: 7,
  thesis_card: 8,
  stamp: 4.5,
  source_credit: 5,
};

/**
 * Durations the cards were created with before they were lengthened (they left the screen too soon).
 * A saved card that still has exactly its old default gets the current one; any other value was set by hand.
 */
// Second lengthening (12/04/2026): every default got 1 more second; cards still at the previous default follow it.
const LEGACY_DOC_GRAPHIC_DEFAULT_DURATION: Partial<Record<DocGraphicKind, number[]>> = {
  date_card: [3.6, 5],
  quote_card: [7],
  route_map: [6],
  circle_mark: [3, 4],
  name_tag: [4, 6],
  thesis_card: [5, 7],
  stamp: [2.6, 3.5],
};
const upgradeLegacyGraphicDuration = (kind: unknown, durationSec: number): number => {
  const legacy = LEGACY_DOC_GRAPHIC_DEFAULT_DURATION[kind as DocGraphicKind];
  return Array.isArray(legacy) && legacy.some((v) => Math.abs(durationSec - v) < 0.005)
    ? DOC_GRAPHIC_DEFAULT_DURATION[kind as DocGraphicKind]
    : durationSec;
};

export const DOC_GRAPHIC_KIND_LABEL: Record<DocGraphicKind, string> = {
  date_card: 'Fecha y lugar',
  quote_card: 'Cita de fuente',
  route_map: 'Ruta en el mapa',
  circle_mark: 'Círculo rojo',
  name_tag: 'Etiqueta de nombre',
  thesis_card: 'Tesis tachada',
  stamp: 'Sello',
  source_credit: 'Crédito de archivo',
};

/** Fonts used by the layer (CSS family name = libass font name). */
export const DOC_GRAPHIC_FONTS = {
  poster: 'League Gothic',
  serif: 'Georgia',
  typewriter: 'Courier New',
} as const;

export type DocGraphicFontName = (typeof DOC_GRAPHIC_FONTS)[keyof typeof DOC_GRAPHIC_FONTS];

/**
 * Vertical metrics read from the bundled TTFs (data/fonts): libass sizes a line as (winAscent + winDescent),
 * so the SVG painter needs them to put its baseline where libass puts the glyphs.
 */
export const DOC_GRAPHIC_FONT_METRICS: Record<DocGraphicFontName, { heightRatio: number; ascentRatio: number; bold: boolean }> = {
  'League Gothic': { heightRatio: 1.3015, ascentRatio: 1.0515, bold: false },
  Georgia: { heightRatio: 1.1362, ascentRatio: 0.917, bold: true },
  // Courier New Bold (macOS /System/Library/Fonts/Supplemental; also on iPhone)
  'Courier New': { heightRatio: 1.1328, ascentRatio: 0.8325, bold: true },
};

/** Width in stage px of `text` set in `font` at `fontPx` (letter spacing excluded). */
export type DocGraphicMeasure = ((text: string, font: DocGraphicFontName, fontPx: number) => number) & {
  /**
   * Set by a design whose poster letters are a blackletter or a script: the poster rows are then written with
   * capitals only at the start of the main words, as the clips' title is — all in capitals those letters can
   * hardly be read.
   */
  posterCase?: 'capitalized';
  /** The design's animations (Etapa 12); absent = the classic ones */
  motion?: DocGraphicsMotion;
  /** The design's name-tag size (Etapa 12, 16:9 part); absent = 1 */
  nameTagScale?: number;
};

/** Text shadow under every graphic text (stage px), same for SVG and libass. */
export const DOC_GRAPHIC_TEXT_SHADOW = [
  { dy: 3, blur: 12, alpha: 0.9 },
  { dy: 1, blur: 3, alpha: 0.85 },
];

export const DOC_GRAPHIC_COLORS = {
  dateText: '#ffffff',
  dateGold: '#fcd34d',
  paper: '#f2e8d2',
  paperEdge: '#c9b48c',
  ink: '#2a1f14',
  inkSoft: '#6b5843',
  marker: '#fde047',
  route: '#f59e0b',
  routeOutline: '#1a1208',
  routeDot: '#fcd34d',
  labelText: '#ffffff',
  redInk: '#d62828',
  tape: '#111111',
  tapeText: '#f4ecd8',
  tapeRole: '#c9c2b4',
  thesisPanel: '#0b0b0b',
  thesisOld: '#e8e2d6',
  stampInk: '#c1121f',
};

export function stageWidthFor(aspect: '16:9' | '9:16'): number {
  return aspect === '9:16'
    ? (DOC_GRAPHICS_STAGE_HEIGHT * 9) / 16
    : (DOC_GRAPHICS_STAGE_HEIGHT * 16) / 9;
}

export function newDocGraphicId(kind: DocGraphicKind): string {
  return `${kind}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

export function graphicEndSec(g: DocGraphic): number {
  return g.startSec + Math.max(0.5, Number(g.durationSec) || 0);
}

/**
 * Overall opacity (0..1) of a graphic at timeline second `t` (fade in / hold / fade out). `fade`: the design's
 * fade (docGraphicFadeSec); absent, the classic one.
 */
export function graphicAlpha(g: DocGraphic, t: number, fade?: { inSec: number; outSec: number }): number {
  const s = g.startSec;
  const e = graphicEndSec(g);
  if (t < s || t > e) return 0;
  const fin = Math.min(fade ? fade.inSec : DOC_GRAPHIC_FADE_IN_SEC, (e - s) / 3);
  const fout = Math.min(fade ? fade.outSec : DOC_GRAPHIC_FADE_OUT_SEC, (e - s) / 3);
  if (t < s + fin) return clamp((t - s) / fin, 0, 1);
  if (t > e - fout) return clamp((e - t) / fout, 0, 1);
  return 1;
}

/** Whether a graphic has something to draw yet (one added by hand starts with empty text). */
export function isGraphicDrawable(g: DocGraphic): boolean {
  switch (g.kind) {
    case 'date_card':
      return Boolean(String(g.line1 || '').trim());
    case 'quote_card':
      return Boolean(String(g.quote || '').trim());
    case 'name_tag':
      return Boolean(String(g.name || '').trim());
    case 'thesis_card':
      return Boolean(String(g.oldText || '').trim() || String(g.newText || '').trim());
    case 'stamp':
    case 'source_credit':
      return Boolean(String(g.text || '').trim());
    case 'route_map':
      return Array.isArray(g.points) && g.points.length >= 2;
    default:
      return true;
  }
}

/** Whether a graphic is drawn in this export / viewer format. */
export function graphicShowsInAspect(g: DocGraphic, aspect: '16:9' | '9:16'): boolean {
  if (g.kind === 'route_map' || g.kind === 'circle_mark') return g.aspect === aspect;
  return true;
}

/** Typewriter timing shared by every typed text (layout and sound): one step per visible character. */
/** Typewriter pace: 10 letters a second, so each key is heard on its own (a long text speeds up to fit the cap). */
export const TYPE_STEP_SEC = 0.1;
export const TYPE_MAX_TOTAL_SEC = 2.4;

export function typewriterSteps(text: string, t0: number, maxStep: number, maxTotal: number): number[] {
  const chars = Array.from(String(text || ''));
  const visible = chars.filter((c) => !/\s/.test(c)).length || 1;
  const step = Math.min(maxStep, maxTotal / visible);
  let k = 0;
  return chars.map((ch) => {
    const at = t0 + k * step;
    if (!/\s/.test(ch)) k += 1;
    return Number(at.toFixed(3));
  });
}

// --- The design's animations (Etapa 12, 12/13/2026); without a design every time is exactly the classic one ---

/** How long the pen strokes take next to the classic ones */
export function markSpeedOf(motion: DocGraphicsMotion | undefined): number {
  return motion?.marks === 'quick' ? 0.55 : motion?.marks === 'slow' ? 1.8 : 1;
}
/** How long the map's journey takes next to the classic one */
function routeSpeedOf(motion: DocGraphicsMotion | undefined): number {
  return motion?.route === 'quick' ? 0.6 : motion?.route === 'slow' ? 1.6 : 1;
}
/**
 * The typed rows of one graphic as the design's text animation wants them: typed (as always), typed twice as fast,
 * word by word, or the whole text at once. `endShift` is how much earlier (negative) or later the typing ends, so
 * what comes after it (the second line, the rule, the role) moves with it.
 */
function applyTextMotion(rows: GraphicTextRow[], motion: DocGraphicsMotion | undefined): number {
  const mode = motion?.text || 'type';
  const typed = rows.filter((r) => r.charAppear && r.charAppear.length);
  if (mode === 'type' || typed.length === 0) return 0;
  const all = typed.flatMap((r) => r.charAppear!);
  const t0 = Math.min(...all);
  const tEnd = Math.max(...all);
  const fix = (n: number) => Number(n.toFixed(3));
  if (mode === 'fast_type') {
    for (const r of typed) r.charAppear = r.charAppear!.map((t) => fix(t0 + (t - t0) * 0.5));
    return fix(t0 + (tEnd - t0) * 0.5 - tEnd);
  }
  if (mode === 'words') {
    let last = t0;
    for (const r of typed) {
      const chars = Array.from(r.text);
      let wordStart = r.charAppear![0];
      r.charAppear = r.charAppear!.map((t, i) => {
        if (/\s/.test(chars[i])) return t;
        if (i === 0 || /\s/.test(chars[i - 1])) wordStart = t;
        last = Math.max(last, wordStart);
        return wordStart;
      });
    }
    return fix(last - tEnd);
  }
  // 'fade': the whole text at once, fading in
  for (const r of typed) {
    delete r.charAppear;
    r.appearSec = fix(t0);
    r.appearFadeSec = 0.5;
  }
  return fix(t0 + 0.5 - tEnd);
}

/** Greedy word wrap with a measure function. */
function wrapWords(text: string, maxW: number, widthOf: (s: string) => number): string[] {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const rows: string[] = [];
  let cur = '';
  for (const w of words) {
    const cand = cur ? `${cur} ${w}` : w;
    if (!cur || widthOf(cand) <= maxW + 1e-6) cur = cand;
    else {
      rows.push(cur);
      cur = w;
    }
  }
  if (cur) rows.push(cur);
  return rows;
}

const upperEs = (s: string) => String(s || '').trim().toLocaleUpperCase('es-ES');
const POSTER_SMALL_WORDS = new Set(
  'de del la las el los y e o u a al en que un una por con se su sus lo para sin of the and in at to an for on by with from'.split(' ')
);
/** A poster row's text: all capitals, or (measure.posterCase) capitals at the start of the main words. */
const posterEs = (s: string, measure: DocGraphicMeasure): string => {
  if (measure.posterCase !== 'capitalized') return upperEs(s);
  let first = true;
  return String(s || '')
    .trim()
    .toLocaleLowerCase('es-ES')
    .split(/(\s+)/)
    .map((tok) => {
      if (!tok || /^\s+$/.test(tok)) return tok;
      const small = !first && POSTER_SMALL_WORDS.has(tok.replace(/[^a-záéíóúñü]/g, ''));
      first = false;
      return small ? tok : tok.replace(/[a-záéíóúñü]/, (c) => c.toLocaleUpperCase('es-ES'));
    })
    .join('');
};

// ---------------------------------------------------------------------------------------------------
// Date / place card
// ---------------------------------------------------------------------------------------------------

export interface GraphicTextRow {
  text: string;
  font: DocGraphicFontName;
  fontPx: number;
  letterSpacingEm: number;
  color: string;
  /** 'middle': x is the centre of the row; 'start': x is its left edge. */
  anchor: 'middle' | 'start';
  x: number;
  yCenter: number;
  /** Typewriter: timeline second at which each character of `text` appears. */
  charAppear?: number[];
  /** Whole-row fade in (seconds) starting at `appearSec`. */
  appearSec?: number;
  appearFadeSec?: number;
}

export interface DateCardLayout {
  rows: GraphicTextRow[];
  /** Gold rule drawn between the two lines, growing from `anchor` over [t0, t1]. */
  rule: { x: number; y: number; w: number; h: number; anchor: 'middle' | 'start'; t0: number; t1: number } | null;
}

export function layoutDateCard(
  g: DateCardGraphic,
  stageW: number,
  stageH: number,
  measure: DocGraphicMeasure
): DateCardLayout {
  const isV = stageW < stageH;
  const lowerLeft = (g.placed?.position || g.position) === 'lower_left';
  const maxW = stageW * (isV ? 0.86 : lowerLeft ? 0.6 : 0.72);
  const line1 = posterEs(officialSloganOnCard(g.line1), measure);
  const line2 = upperEs(officialSloganOnCard(g.line2 || ''));
  const sp1 = 0.03;
  const sp2 = 0.2;
  const w1 = (s: string, px: number) => measure(s, 'League Gothic', px) + s.length * sp1 * px;
  const w2 = (s: string, px: number) => measure(s, 'Georgia', px) + s.length * sp2 * px;

  const basePx1 = isV ? 40 : 54;
  const minPx1 = isV ? 24 : 30;
  let px1 = basePx1;
  if (line1) {
    const full = w1(line1, 100) / 100;
    px1 = clamp(maxW / Math.max(0.01, full), minPx1, basePx1);
  }
  const rows1 = line1 ? wrapWords(line1, maxW, (s) => w1(s, px1)) : [];
  const px2 = isV ? 10.5 : 12.5;
  const rows2 = line2 ? wrapWords(line2, maxW, (s) => w2(s, px2)) : [];

  const rowH1 = px1 * 1.02;
  const rowH2 = px2 * 1.7;
  const gap = rows1.length && rows2.length ? 14 : 0;
  const blockH = rows1.length * rowH1 + gap + rows2.length * rowH2;
  const anchor: 'middle' | 'start' = lowerLeft ? 'start' : 'middle';
  const x = lowerLeft ? stageW * (isV ? 0.07 : 0.06) : stageW / 2;
  const top = lowerLeft
    ? stageH * (isV ? 0.7 : 0.74) - blockH
    : stageH * (isV ? 0.4 : 0.42) - blockH / 2;

  const t0 = g.startSec + 0.1;
  const typed = rows1.join(' ');
  const visibleChars = typed.replace(/\s/g, '').length || 1;
  const step = Math.min(TYPE_STEP_SEC, TYPE_MAX_TOTAL_SEC / visibleChars);
  let k = 0;
  const rows: GraphicTextRow[] = [];
  rows1.forEach((r, i) => {
    const appear = Array.from(r).map((ch) => {
      const at = t0 + k * step;
      if (!/\s/.test(ch)) k += 1;
      return Number(at.toFixed(3));
    });
    rows.push({
      text: r,
      font: 'League Gothic',
      fontPx: px1,
      letterSpacingEm: sp1,
      color: DOC_GRAPHIC_COLORS.dateText,
      anchor,
      x,
      yCenter: top + (i + 0.5) * rowH1,
      charAppear: appear,
    });
  });
  const typeEnd = t0 + visibleChars * step + applyTextMotion(rows, measure.motion);
  const markK = markSpeedOf(measure.motion);
  rows2.forEach((r, i) => {
    rows.push({
      text: r,
      font: 'Georgia',
      fontPx: px2,
      letterSpacingEm: sp2,
      color: DOC_GRAPHIC_COLORS.dateGold,
      anchor,
      x,
      yCenter: top + rows1.length * rowH1 + gap + (i + 0.5) * rowH2,
      appearSec: Number((typeEnd + 0.15).toFixed(3)),
      appearFadeSec: 0.4,
    });
  });
  let rule: DateCardLayout['rule'] = null;
  if (rows1.length) {
    const widest = Math.max(...rows1.map((r) => w1(r, px1)));
    const rw = Math.min(maxW, Math.max(60, widest * 0.6));
    rule = {
      x,
      y: top + rows1.length * rowH1 + (gap ? gap / 2 : 6) - 1,
      w: rw,
      h: 2,
      anchor,
      t0: Number((typeEnd + 0.05).toFixed(3)),
      t1: Number((typeEnd + 0.05 + 0.45 * markK).toFixed(3)),
    };
  }
  return { rows, rule };
}

// ---------------------------------------------------------------------------------------------------
// Source quote card
// ---------------------------------------------------------------------------------------------------

export interface QuoteCardLayout {
  cx: number;
  cy: number;
  w: number;
  h: number;
  /** Degrees, clockwise on screen (SVG rotate). */
  angle: number;
  quoteRows: GraphicTextRow[];
  sourceRows: GraphicTextRow[];
  /** Marker highlights in unrotated stage coordinates, each growing left to right over [t0, t1]. */
  highlights: Array<{ x: number; y: number; w: number; h: number; t0: number; t1: number }>;
}

export function normalizeQuoteText(q: string): string {
  const t = String(q || '').trim().replace(/^[«"“'‘]+|[»"”'’]+$/g, '').trim();
  return t ? `«${t}»` : '';
}

export function layoutQuoteCard(
  g: QuoteCardGraphic,
  stageW: number,
  stageH: number,
  measure: DocGraphicMeasure
): QuoteCardLayout {
  const isV = stageW < stageH;
  const side = isV ? 'center' : g.placed?.side || g.side || 'right';
  const w = isV ? stageW * 0.86 : stageW * 0.44;
  const pad = isV ? 14 : 18;
  const fontPx = isV ? 12.5 : 15;
  const lineH = fontPx * 1.38;
  const srcPx = isV ? 8.5 : 9.5;
  const srcLineH = srcPx * 1.45;
  // (a real quote is never touched: only a card whose whole text is the slogan)
  const quote = normalizeQuoteText(isOnlySlogan(g.quote) ? officialSloganOnCard(g.quote) : g.quote);
  const textW = w - 2 * pad;
  const qRows = wrapWords(quote, textW, (s) => measure(s, 'Georgia', fontPx));
  const srcText = g.source ? (g.plainSource ? String(g.source).trim() : `Fuente: ${String(g.source).trim()}`) : '';
  const sRows = srcText ? wrapWords(srcText, textW, (s) => measure(s, 'Georgia', srcPx)) : [];
  const srcGap = sRows.length ? 10 : 0;
  const h = pad + qRows.length * lineH + srcGap + sRows.length * srcLineH + pad;
  const cx = side === 'left' ? stageW * 0.27 : side === 'right' ? stageW * 0.73 : stageW / 2;
  const quoteY = g.placed?.yPct ?? g.yPct;
  const cy = Number.isFinite(Number(quoteY))
    ? clamp(stageH * (clamp(Number(quoteY), 15, 85) / 100), h / 2 + 8, stageH - h / 2 - 8)
    : stageH * (isV ? 0.42 : 0.45);
  const angle = side === 'left' ? -1.6 : side === 'right' ? 1.6 : -1;
  const left = cx - w / 2;
  const top = cy - h / 2;

  const quoteRows: GraphicTextRow[] = qRows.map((r, i) => ({
    text: r,
    font: 'Georgia',
    fontPx,
    letterSpacingEm: 0,
    color: DOC_GRAPHIC_COLORS.ink,
    anchor: 'start',
    x: left + pad,
    yCenter: top + pad + (i + 0.5) * lineH,
  }));
  const sourceRows: GraphicTextRow[] = sRows.map((r, i) => ({
    text: r,
    font: 'Georgia',
    fontPx: srcPx,
    letterSpacingEm: 0,
    color: DOC_GRAPHIC_COLORS.inkSoft,
    anchor: 'start',
    x: left + pad,
    yCenter: top + pad + qRows.length * lineH + srcGap + (i + 0.5) * srcLineH,
  }));

  // Highlight: the chosen phrase (or the whole quote) found in the wrapped rows
  const fold = (s: string) =>
    s
      .toLocaleLowerCase('es-ES')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '');
  const joined = qRows.join(' ');
  const want = String(g.highlight || '').trim().replace(/^[«"“]+|[»"”]+$/g, '');
  let hs = 0;
  let he = 0;
  if (want) {
    const at = fold(joined).indexOf(fold(want));
    if (at >= 0) {
      hs = at;
      he = at + want.length;
    }
  }
  if (he <= hs) {
    hs = joined.startsWith('«') ? 1 : 0;
    he = joined.endsWith('»') ? joined.length - 1 : joined.length;
  }
  const pieces: Array<{ x: number; y: number; w: number; h: number }> = [];
  let offset = 0;
  qRows.forEach((r, i) => {
    const rs = offset;
    const re = offset + r.length;
    offset = re + 1;
    const a = Math.max(hs, rs);
    const b = Math.min(he, re);
    if (b <= a) return;
    const pre = r.slice(0, a - rs);
    const seg = r.slice(a - rs, b - rs);
    const x0 = left + pad + measure(pre, 'Georgia', fontPx) - 2;
    const sw = measure(seg, 'Georgia', fontPx) + 4;
    pieces.push({ x: x0, y: top + pad + (i + 0.5) * lineH - fontPx * 0.5, w: sw, h: fontPx * 1.08 });
  });
  const totalW = pieces.reduce((s, p) => s + p.w, 0) || 1;
  const h0 = g.startSec + 0.8;
  const hDur = 1.2 * clamp(totalW / 260, 0.6, 2.2) * markSpeedOf(measure.motion);
  let acc = 0;
  const highlights = pieces.map((p) => {
    const t0 = h0 + (acc / totalW) * hDur;
    acc += p.w;
    const t1 = h0 + (acc / totalW) * hDur;
    return { ...p, t0: Number(t0.toFixed(3)), t1: Number(t1.toFixed(3)) };
  });
  return { cx, cy, w, h, angle, quoteRows, sourceRows, highlights };
}

// ---------------------------------------------------------------------------------------------------
// Animated route over a map
// ---------------------------------------------------------------------------------------------------

export interface RouteDash {
  /** Straight pieces of the dash (a dash bends where the route bends). */
  pieces: Array<{ x1: number; y1: number; x2: number; y2: number }>;
  appearSec: number;
}

export interface RouteLayout {
  pts: Array<{ x: number; y: number }>;
  length: number;
  drawStart: number;
  drawEnd: number;
  dashes: RouteDash[];
  lineWidth: number;
  outlineWidth: number;
  startDot: { x: number; y: number; r: number; appearSec: number };
  label: { text: string; x: number; y: number; fontPx: number; appearSec: number } | null;
  startLabel: { text: string; x: number; y: number; fontPx: number; appearSec: number } | null;
  icon: RouteIcon;
  iconSize: number;
}

const easeInOut = (p: number) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(p, 0, 1));
const easeInOutInv = (y: number) => Math.acos(1 - 2 * clamp(y, 0, 1)) / Math.PI;

export function layoutRoute(g: RouteMapGraphic, stageW: number, stageH: number, motion?: DocGraphicsMotion): RouteLayout | null {
  const pts = (Array.isArray(g.points) ? g.points : [])
    .filter((p) => Number.isFinite(Number(p?.xPct)) && Number.isFinite(Number(p?.yPct)))
    .map((p) => ({ x: (clamp(Number(p.xPct), 0, 100) / 100) * stageW, y: (clamp(Number(p.yPct), 0, 100) / 100) * stageH }));
  if (pts.length < 2) return null;
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  }
  const length = cum[cum.length - 1];
  if (length < 4) return null;
  const end = graphicEndSec(g);
  const drawStart = g.startSec + 0.4;
  const maxDraw = Math.max(0.8, end - drawStart - 1.2);
  const drawSec = clamp(Number(g.drawSec) > 0 ? Number(g.drawSec) : length / 170, 1.4, 4.5) * routeSpeedOf(motion);
  const drawDur = Math.min(drawSec, maxDraw);
  const drawEnd = drawStart + drawDur;
  const pointAtDist = (d: number) => {
    const dd = clamp(d, 0, length);
    let i = 1;
    while (i < cum.length - 1 && cum[i] < dd) i++;
    const segLen = cum[i] - cum[i - 1] || 1;
    const f = (dd - cum[i - 1]) / segLen;
    return { x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * f, y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * f, seg: i };
  };
  const timeAtDist = (d: number) => drawStart + drawDur * easeInOutInv(d / length);
  const period = 14;
  const dashLen = 8;
  const dashes: RouteDash[] = [];
  for (let d = 0; d < length - 0.5; d += period) {
    const d2 = Math.min(length, d + dashLen);
    const a = pointAtDist(d);
    const b = pointAtDist(d2);
    const pieces: RouteDash['pieces'] = [];
    let cur = { x: a.x, y: a.y };
    for (let v = a.seg; v < b.seg; v++) {
      pieces.push({ x1: cur.x, y1: cur.y, x2: pts[v].x, y2: pts[v].y });
      cur = { x: pts[v].x, y: pts[v].y };
    }
    pieces.push({ x1: cur.x, y1: cur.y, x2: b.x, y2: b.y });
    dashes.push({ pieces, appearSec: Number(timeAtDist((d + d2) / 2).toFixed(3)) });
  }
  const last = pts[pts.length - 1];
  const isV = stageW < stageH;
  const labelPx = isV ? 11 : 13;
  const label = String(g.label || '').trim()
    ? {
        text: upperEs(g.label || ''),
        x: clamp(last.x, stageW * 0.12, stageW * 0.88),
        y: last.y < stageH * 0.18 ? last.y + 28 : last.y - 28,
        fontPx: labelPx,
        appearSec: Number((drawEnd + 0.1).toFixed(3)),
      }
    : null;
  const first = pts[0];
  const startLabel = String(g.startLabel || '').trim()
    ? {
        text: upperEs(g.startLabel || ''),
        x: clamp(first.x, stageW * 0.12, stageW * 0.88),
        y: first.y < stageH * 0.18 ? first.y + 28 : first.y - 28,
        fontPx: labelPx,
        appearSec: Number((g.startSec + 0.15).toFixed(3)),
      }
    : null;
  return {
    pts,
    length,
    drawStart,
    drawEnd,
    dashes,
    lineWidth: 3.2,
    outlineWidth: 1.3,
    startDot: { x: pts[0].x, y: pts[0].y, r: 5.5, appearSec: g.startSec + 0.05 },
    label,
    startLabel,
    icon: g.icon || 'ship',
    iconSize: isV ? 22 : 26,
  };
}

/** Head of the route at timeline second `t`: position and heading (radians, screen y down). */
export function routeHeadAt(r: RouteLayout, t: number): { x: number; y: number; angle: number } {
  const p = r.drawEnd > r.drawStart ? (t - r.drawStart) / (r.drawEnd - r.drawStart) : 1;
  const d = r.length * easeInOut(p);
  const at = (dist: number) => {
    let acc = 0;
    for (let i = 1; i < r.pts.length; i++) {
      const sl = Math.hypot(r.pts[i].x - r.pts[i - 1].x, r.pts[i].y - r.pts[i - 1].y);
      if (acc + sl >= dist || i === r.pts.length - 1) {
        const f = sl > 0 ? clamp((dist - acc) / sl, 0, 1) : 0;
        return { x: r.pts[i - 1].x + (r.pts[i].x - r.pts[i - 1].x) * f, y: r.pts[i - 1].y + (r.pts[i].y - r.pts[i - 1].y) * f };
      }
      acc += sl;
    }
    return r.pts[r.pts.length - 1];
  };
  const here = at(d);
  const back = at(Math.max(0, d - 6));
  const ahead = at(Math.min(r.length, d + 6));
  const angle = Math.atan2(ahead.y - back.y, ahead.x - back.x);
  return { x: here.x, y: here.y, angle: Number.isFinite(angle) ? angle : 0 };
}

/**
 * Icon outlines (closed polygons, nose pointing +x, centred on 0,0, 1 unit = icon size). A ship heading left
 * is mirrored instead of turned upside down.
 */
const ICON_SHAPES: Record<Exclude<RouteIcon, 'dot'>, Array<Array<[number, number]>>> = {
  ship: [
    // hull
    [
      [-0.5, 0.12],
      [0.5, 0.12],
      [0.36, 0.34],
      [-0.4, 0.34],
    ],
    // main sail
    [
      [-0.06, 0.06],
      [-0.06, -0.5],
      [0.3, 0.06],
    ],
    // rear sail
    [
      [-0.12, 0.06],
      [-0.12, -0.38],
      [-0.42, 0.06],
    ],
  ],
  arrow: [
    [
      [0.5, 0],
      [-0.4, -0.36],
      [-0.18, 0],
      [-0.4, 0.36],
    ],
  ],
};

/** Icon polygons placed at (x, y) with heading `angle`, in stage px. */
export function routeIconPolygons(
  icon: RouteIcon,
  size: number,
  x: number,
  y: number,
  angle: number
): Array<Array<[number, number]>> {
  if (icon === 'dot') return [];
  const shape = ICON_SHAPES[icon] || ICON_SHAPES.ship;
  // A ship stays upright: it faces left or right and only leans a little with the route
  const isShip = icon === 'ship';
  const mirror = isShip && Math.cos(angle) < 0;
  let rot = angle;
  if (isShip) {
    let base = mirror ? angle - Math.PI : angle;
    while (base > Math.PI) base -= 2 * Math.PI;
    while (base < -Math.PI) base += 2 * Math.PI;
    rot = clamp(base, -0.35, 0.35);
  }
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  return shape.map((poly) =>
    poly.map(([px, py]) => {
      const lx = (mirror ? -px : px) * size;
      const ly = py * size;
      return [x + lx * c - ly * s, y + lx * s + ly * c] as [number, number];
    })
  );
}

// ---------------------------------------------------------------------------------------------------
// Red circle drawn by hand
// ---------------------------------------------------------------------------------------------------

/** Small deterministic hash of a graphic id (the same wobble in the viewer and in the export). */
function idSeed(id: string): number {
  let h = 2166136261;
  for (const ch of String(id || '')) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0) / 4294967296;
}

export interface CircleLayout {
  /** Points of the hand-drawn loop, in drawing order. */
  pts: Array<{ x: number; y: number }>;
  width: number;
  t0: number;
  t1: number;
}

export function layoutCircleMark(g: CircleMarkGraphic, stageW: number, stageH: number, motion?: DocGraphicsMotion): CircleLayout {
  const cx = (clamp(Number(g.xPct), 0, 100) / 100) * stageW;
  const cy = (clamp(Number(g.yPct), 0, 100) / 100) * stageH;
  const r = (clamp(Number(g.rPct) || 9, 2, 45) / 100) * stageH;
  const seed = idSeed(g.id) * Math.PI * 2;
  const n = 72;
  const turns = 1.15;
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= n; i++) {
    const f = i / n;
    const th = -Math.PI * 0.55 + f * turns * Math.PI * 2;
    const wob = 1 + 0.06 * Math.sin(3 * th + seed) + 0.03 * Math.sin(7 * th + seed * 1.7) + 0.06 * f;
    pts.push({ x: cx + Math.cos(th) * r * 1.25 * wob, y: cy + Math.sin(th) * r * 0.9 * wob });
  }
  const t0 = g.startSec + 0.05;
  return { pts, width: 3.6, t0, t1: t0 + 0.45 * markSpeedOf(motion) };
}

/** How much of the circle is drawn at `t` (0..1, quick ease-out like a pen stroke). */
export function circleProgress(c: CircleLayout, t: number): number {
  const p = clamp((t - c.t0) / Math.max(0.01, c.t1 - c.t0), 0, 1);
  return 1 - (1 - p) * (1 - p);
}

// ---------------------------------------------------------------------------------------------------
// Name tag (black tape, typewritten)
// ---------------------------------------------------------------------------------------------------

export interface NameTagLayout {
  box: { x: number; y: number; w: number; h: number; angle: number };
  rows: GraphicTextRow[];
  line: { x1: number; y1: number; x2: number; y2: number; t0: number; t1: number } | null;
  /** Trade icon before the name (stage px, same rotation as the box); it fades in with the first letter. */
  icon: { polygons: Array<Array<[number, number]>>; appearSec: number } | null;
}

export function layoutNameTag(
  g: NameTagGraphic,
  stageW: number,
  stageH: number,
  measure: DocGraphicMeasure,
  aspect: '16:9' | '9:16'
): NameTagLayout {
  const isV = stageW < stageH;
  // ~20% larger since 2026-12-05 (user: "un poquito más grandes"; was 12.5/14.5 name, 9/10 role, pad 10/7)
  // The design's name-tag size (Etapa 12, 16:9 part; 1 without a design)
  const tagK = Number(measure.nameTagScale) > 0 ? Number(measure.nameTagScale) : 1;
  const namePx = (isV ? 15 : 17.5) * tagK;
  const rolePx = (isV ? 11 : 12) * tagK;
  const padX = 12 * tagK;
  const padY = 8 * tagK;
  const name = upperEs(g.name);
  const role = String(g.role || '').trim();
  const maxTextW = stageW * (isV ? 0.8 : 0.5);
  const nameRows = wrapWords(name, maxTextW, (s) => measure(s, 'Courier New', namePx));
  const roleRows = role ? wrapWords(role, maxTextW, (s) => measure(s, 'Courier New', rolePx)) : [];
  const textW = Math.max(
    ...nameRows.map((r) => measure(r, 'Courier New', namePx)),
    ...roleRows.map((r) => measure(r, 'Courier New', rolePx)),
    40
  );
  const nameLh = namePx * 1.3;
  const roleLh = rolePx * 1.35;
  const textH = nameRows.length * nameLh + (roleRows.length ? 3 + roleRows.length * roleLh : 0);
  // Trade icon (new documentaries): a square as tall as the text, before it
  const tradeIcon = g.icon ? normalizeTradeIcon(g.icon) : '';
  const iconSize = tradeIcon ? Math.max(namePx * 1.25, Math.min(textH, namePx * 2.2)) : 0;
  const iconGap = tradeIcon ? 9 : 0;
  const w = textW + 2 * padX + iconSize + iconGap;
  const h = padY * 2 + Math.max(textH, iconSize);
  const hasTarget = Boolean(g.target) && (g.targetAspect || '16:9') === aspect;
  let x: number;
  let y: number;
  let tx = 0;
  let ty = 0;
  if (hasTarget) {
    tx = (clamp(Number(g.target!.xPct), 0, 100) / 100) * stageW;
    ty = (clamp(Number(g.target!.yPct), 0, 100) / 100) * stageH;
    const toRight = tx < stageW * 0.55;
    x = toRight ? tx + stageW * 0.06 : tx - stageW * 0.06 - w;
    y = ty - stageH * 0.16 - h / 2;
    x = clamp(x, stageW * 0.03, stageW * 0.97 - w);
    y = clamp(y, stageH * 0.06, stageH * 0.74 - h);
  } else {
    // Names said close together share the screen: one on each side, further ones stacked above (16:9);
    // a single stacked column in 9:16, where a tag can take most of the width
    const side = !isV && (g.placed?.side || g.slot?.side) === 'right' ? 'right' : 'left';
    // Moved to the other corner (a face was under its own): it sits at the bottom there
    const level = g.placed?.side ? 0 : Math.max(0, Number(isV ? g.slot?.column : g.slot?.level) || 0);
    const margin = stageW * (isV ? 0.07 : 0.06);
    x = side === 'right' ? stageW - margin - w : margin;
    // stacked tags never overlap, even when a tag is taller than the usual step
    y = stageH * (isV ? 0.7 : 0.74) - h - level * Math.max(stageH * (isV ? 0.13 : 0.16), h + 6);
    y = Math.max(stageH * 0.06, y);
  }
  const t0 = g.startSec + 0.15;
  const nameAppear = typewriterSteps(nameRows.join(' '), t0, TYPE_STEP_SEC, TYPE_MAX_TOTAL_SEC);
  let ci = 0;
  const rows: GraphicTextRow[] = [];
  nameRows.forEach((r, i) => {
    const appear = Array.from(r).map(() => nameAppear[ci++] ?? t0);
    ci += 1; // the joining space
    rows.push({
      text: r,
      font: 'Courier New',
      fontPx: namePx,
      letterSpacingEm: 0,
      color: DOC_GRAPHIC_COLORS.tapeText,
      anchor: 'start',
      x: x + padX + iconSize + iconGap,
      yCenter: y + padY + Math.max(0, (iconSize - textH) / 2) + (i + 0.5) * nameLh,
      charAppear: appear,
    });
  });
  const typedEnd = (nameAppear.length ? nameAppear[nameAppear.length - 1] : t0) + applyTextMotion(rows, measure.motion);
  roleRows.forEach((r, i) => {
    rows.push({
      text: r,
      font: 'Courier New',
      fontPx: rolePx,
      letterSpacingEm: 0,
      color: DOC_GRAPHIC_COLORS.tapeRole,
      anchor: 'start',
      x: x + padX + iconSize + iconGap,
      yCenter: y + padY + Math.max(0, (iconSize - textH) / 2) + nameRows.length * nameLh + 3 + (i + 0.5) * roleLh,
      appearSec: Number((typedEnd + 0.1).toFixed(3)),
      appearFadeSec: 0.3,
    });
  });
  let line: NameTagLayout['line'] = null;
  if (hasTarget) {
    const fromRight = tx > x + w;
    const lx = fromRight ? x + w : tx < x ? x : x + w / 2;
    const ly = fromRight || tx < x ? y + h / 2 : y + h;
    line = { x1: lx, y1: ly, x2: tx, y2: ty, t0: Number((t0 + 0.1).toFixed(3)), t1: Number((t0 + 0.1 + 0.35 * markSpeedOf(measure.motion)).toFixed(3)) };
  }
  const icon = tradeIcon
    ? {
        polygons: tradeIconPolygons(tradeIcon, iconSize * 0.92, x + padX + iconSize / 2, y + h / 2),
        appearSec: Number(t0.toFixed(3)),
      }
    : null;
  return { box: { x, y, w, h, angle: -1.5 }, rows, line, icon };
}

// ---------------------------------------------------------------------------------------------------
// Trade icons of the name tags (language-neutral: a pictogram instead of a written role)
// ---------------------------------------------------------------------------------------------------

export const TRADE_ICONS = [
  'ruler',
  'soldier',
  'priest',
  'scientist',
  'doctor',
  'engineer',
  'worker',
  'sailor',
  'explorer',
  'merchant',
  'politician',
  'writer',
  'judge',
  'farmer',
  'aviator',
  'scholar',
  'artist',
  'person',
] as const;
export type TradeIcon = (typeof TRADE_ICONS)[number];

/** Names shown in the editor's selector. */
export const TRADE_ICON_LABELS: Record<TradeIcon, string> = {
  ruler: '👑 Rey, reina, gobernante',
  soldier: '⚔️ Soldado, militar',
  priest: '✝️ Religioso',
  scientist: '⚗️ Científico',
  doctor: '➕ Médico, enfermera',
  engineer: '⚙️ Ingeniero, inventor',
  worker: '🔨 Obrero, constructor',
  sailor: '⚓ Marinero, capitán',
  explorer: '🧭 Explorador',
  merchant: '💰 Comerciante, banquero',
  politician: '🏛️ Político',
  writer: '🪶 Escritor, periodista',
  judge: '⚖️ Juez, abogado',
  farmer: '🌾 Agricultor',
  aviator: '✈️ Aviador',
  scholar: '📖 Erudito, maestro',
  artist: '🖌️ Artista',
  person: '👤 Persona',
};

const TRADE_ICON_SYNONYMS: Record<string, TradeIcon> = {
  king: 'ruler', queen: 'ruler', emperor: 'ruler', monarch: 'ruler', crown: 'ruler',
  warrior: 'soldier', general: 'soldier', military: 'soldier', sword: 'soldier',
  monk: 'priest', nun: 'priest', bishop: 'priest', pope: 'priest', religious: 'priest',
  chemist: 'scientist', physicist: 'scientist', researcher: 'scientist',
  nurse: 'doctor', physician: 'doctor', surgeon: 'doctor', medic: 'doctor',
  inventor: 'engineer', architect: 'engineer',
  builder: 'worker', laborer: 'worker', labourer: 'worker', miner: 'worker',
  captain: 'sailor', navigator: 'sailor', admiral: 'sailor',
  conqueror: 'explorer', traveler: 'explorer', traveller: 'explorer',
  banker: 'merchant', trader: 'merchant', businessman: 'merchant',
  president: 'politician', governor: 'politician', mayor: 'politician', diplomat: 'politician', senator: 'politician',
  journalist: 'writer', poet: 'writer', author: 'writer', chronicler: 'writer', reporter: 'writer',
  lawyer: 'judge',
  peasant: 'farmer',
  pilot: 'aviator',
  teacher: 'scholar', professor: 'scholar', historian: 'scholar',
  painter: 'artist', sculptor: 'artist', musician: 'artist',
  man: 'person', woman: 'person', child: 'person', other: 'person',
};

/** A trade icon id from Gemini's answer or the selector ("" when it is not one). */
export function normalizeTradeIcon(raw: unknown): TradeIcon | '' {
  const key = String(raw || '').trim().toLowerCase().replace(/^icon\s*[:=]\s*/, '').replace(/[^a-z]/g, '');
  if (!key) return '';
  if ((TRADE_ICONS as readonly string[]).includes(key)) return key as TradeIcon;
  return TRADE_ICON_SYNONYMS[key] || '';
}

type Poly = Array<[number, number]>;
const rectPoly = (x0: number, y0: number, x1: number, y1: number): Poly => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];
const circlePoly = (cx: number, cy: number, r: number, n = 18): Poly =>
  Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)] as [number, number];
  });
const gearPoly = (): Poly => {
  const pts: Poly = [];
  const teeth = 8;
  for (let i = 0; i < teeth; i++) {
    const a0 = (i / teeth) * Math.PI * 2;
    const step = (Math.PI * 2) / teeth;
    for (const [f, r] of [
      [0, 0.34],
      [0.2, 0.34],
      [0.28, 0.47],
      [0.62, 0.47],
      [0.7, 0.34],
    ] as Array<[number, number]>) {
      const a = a0 + f * step;
      pts.push([r * Math.cos(a), r * Math.sin(a)]);
    }
  }
  return pts;
};
const grainPoly = (cx: number, cy: number, dir: number): Poly => [
  [cx, cy - 0.11],
  [cx + 0.09 * dir, cy - 0.02],
  [cx, cy + 0.08],
  [cx - 0.03 * dir, cy - 0.02],
];

/** Pictograms in a unit box centred on 0,0 (filled polygons, no holes; y grows downwards). */
const TRADE_ICON_SHAPES: Record<TradeIcon, Poly[]> = {
  ruler: [
    [[-0.46, 0.3], [-0.46, -0.16], [-0.24, 0.06], [0, -0.34], [0.24, 0.06], [0.46, -0.16], [0.46, 0.3]],
    rectPoly(-0.46, 0.34, 0.46, 0.44),
  ],
  soldier: [
    [[0, -0.5], [0.06, -0.4], [0.06, 0.14], [-0.06, 0.14], [-0.06, -0.4]],
    rectPoly(-0.24, 0.14, 0.24, 0.22),
    rectPoly(-0.045, 0.22, 0.045, 0.4),
    circlePoly(0, 0.44, 0.07, 10),
  ],
  priest: [
    [[-0.08, -0.46], [0.08, -0.46], [0.08, -0.24], [0.3, -0.24], [0.3, -0.08], [0.08, -0.08], [0.08, 0.46], [-0.08, 0.46], [-0.08, -0.08], [-0.3, -0.08], [-0.3, -0.24], [-0.08, -0.24]],
  ],
  scientist: [
    [[-0.08, -0.4], [0.08, -0.4], [0.08, -0.1], [0.38, 0.38], [0.32, 0.45], [-0.32, 0.45], [-0.38, 0.38], [-0.08, -0.1]],
    rectPoly(-0.15, -0.47, 0.15, -0.39),
  ],
  doctor: [
    [[-0.12, -0.42], [0.12, -0.42], [0.12, -0.12], [0.42, -0.12], [0.42, 0.12], [0.12, 0.12], [0.12, 0.42], [-0.12, 0.42], [-0.12, 0.12], [-0.42, 0.12], [-0.42, -0.12], [-0.12, -0.12]],
  ],
  engineer: [gearPoly()],
  worker: [
    [[-0.4, -0.44], [0.2, -0.44], [0.26, -0.36], [0.2, -0.22], [-0.4, -0.22], [-0.46, -0.33]],
    rectPoly(-0.07, -0.22, 0.07, 0.47),
  ],
  sailor: [
    circlePoly(0, -0.39, 0.08, 10),
    rectPoly(-0.05, -0.32, 0.05, 0.36),
    rectPoly(-0.24, -0.24, 0.24, -0.16),
    [[-0.44, 0.02], [-0.34, -0.02], [-0.24, 0.24], [0, 0.32], [0.24, 0.24], [0.34, -0.02], [0.44, 0.02], [0.32, 0.34], [0, 0.46], [-0.32, 0.34]],
  ],
  explorer: [
    [[0, -0.5], [0.11, -0.11], [0.5, 0], [0.11, 0.11], [0, 0.5], [-0.11, 0.11], [-0.5, 0], [-0.11, -0.11]],
  ],
  merchant: [
    [[-0.12, -0.46], [0.12, -0.46], [0.07, -0.3], [0.3, -0.12], [0.42, 0.18], [0.32, 0.44], [-0.32, 0.44], [-0.42, 0.18], [-0.3, -0.12], [-0.07, -0.3]],
  ],
  politician: [
    [[-0.48, -0.16], [0, -0.46], [0.48, -0.16]],
    rectPoly(-0.38, -0.12, -0.26, 0.32),
    rectPoly(-0.06, -0.12, 0.06, 0.32),
    rectPoly(0.26, -0.12, 0.38, 0.32),
    rectPoly(-0.48, 0.34, 0.48, 0.45),
  ],
  writer: [
    [[0.44, -0.47], [0.12, -0.32], [-0.1, -0.04], [-0.2, 0.18], [-0.4, 0.47], [-0.15, 0.17], [0.12, 0.05], [0.32, -0.18]],
  ],
  judge: [
    rectPoly(-0.04, -0.42, 0.04, 0.38),
    rectPoly(-0.44, -0.3, 0.44, -0.23),
    rectPoly(-0.24, 0.37, 0.24, 0.45),
    rectPoly(-0.33, -0.25, -0.31, 0.02),
    rectPoly(0.31, -0.25, 0.33, 0.02),
    [[-0.47, 0.02], [-0.17, 0.02], [-0.24, 0.14], [-0.4, 0.14]],
    [[0.17, 0.02], [0.47, 0.02], [0.4, 0.14], [0.24, 0.14]],
  ],
  farmer: [
    rectPoly(-0.025, -0.16, 0.025, 0.48),
    grainPoly(0, -0.34, 1),
    grainPoly(0.02, -0.2, 1),
    grainPoly(-0.02, -0.2, -1),
    grainPoly(0.02, -0.04, 1),
    grainPoly(-0.02, -0.04, -1),
    grainPoly(0.02, 0.12, 1),
    grainPoly(-0.02, 0.12, -1),
  ],
  aviator: [
    [[-0.06, -0.48], [0.06, -0.48], [0.07, 0.38], [-0.07, 0.38]],
    [[-0.48, 0.04], [0, -0.14], [0.48, 0.04], [0.48, 0.13], [0, 0.0], [-0.48, 0.13]],
    rectPoly(-0.2, 0.36, 0.2, 0.44),
  ],
  scholar: [
    [[-0.47, -0.3], [-0.03, -0.22], [-0.03, 0.38], [-0.47, 0.3]],
    [[0.03, -0.22], [0.47, -0.3], [0.47, 0.3], [0.03, 0.38]],
  ],
  artist: [
    [[0.42, -0.48], [0.48, -0.42], [0.02, 0.08], [-0.06, 0.0]],
    [[-0.06, 0.02], [0.04, 0.12], [-0.06, 0.3], [-0.3, 0.46], [-0.42, 0.42], [-0.26, 0.2]],
  ],
  person: [
    circlePoly(0, -0.24, 0.2, 18),
    [[-0.44, 0.46], [-0.4, 0.16], [-0.2, 0.03], [0.2, 0.03], [0.4, 0.16], [0.44, 0.46]],
  ],
};

/** A trade icon's polygons in stage px, centred at (cx, cy), `size` px wide. */
export function tradeIconPolygons(icon: TradeIcon, size: number, cx: number, cy: number): Poly[] {
  const shape = TRADE_ICON_SHAPES[icon] || TRADE_ICON_SHAPES.person;
  return shape.map((poly) => poly.map(([px, py]) => [cx + px * size, cy + py * size] as [number, number]));
}

// ---------------------------------------------------------------------------------------------------
// Thesis card (old idea struck out, the answer typed under it)
// ---------------------------------------------------------------------------------------------------

export interface ThesisLayout {
  panel: { x: number; y: number; w: number; h: number };
  oldRows: GraphicTextRow[];
  newRows: GraphicTextRow[];
  /** Red strike lines over the old rows, drawn one after the other over [t0, t1]. */
  strikes: Array<{ x: number; y: number; w: number; t0: number; t1: number }>;
}

export function layoutThesisCard(
  g: ThesisCardGraphic,
  stageW: number,
  stageH: number,
  measure: DocGraphicMeasure
): ThesisLayout {
  const isV = stageW < stageH;
  const w = stageW * (isV ? 0.88 : 0.56);
  const pad = isV ? 14 : 18;
  const oldPx = isV ? 14 : 17;
  const newPx = isV ? 26 : 32;
  const textW = w - 2 * pad;
  const oldRowsTxt = wrapWords(officialSloganOnCard(String(g.oldText || '').trim()), textW, (s) => measure(s, 'Georgia', oldPx));
  const sp = 0.03;
  const newText = posterEs(officialSloganOnCard(g.newText), measure);
  const newRowsTxt = wrapWords(newText, textW, (s) => measure(s, 'League Gothic', newPx) + s.length * sp * newPx);
  const oldLh = oldPx * 1.4;
  const newLh = newPx * 1.05;
  const gap = oldRowsTxt.length && newRowsTxt.length ? 12 : 0;
  const h = pad * 2 + oldRowsTxt.length * oldLh + gap + newRowsTxt.length * newLh;
  const x = (stageW - w) / 2;
  const y = stageH * (isV ? 0.42 : 0.45) - h / 2;
  const oldRows: GraphicTextRow[] = oldRowsTxt.map((r, i) => ({
    text: r,
    font: 'Georgia',
    fontPx: oldPx,
    letterSpacingEm: 0,
    color: DOC_GRAPHIC_COLORS.thesisOld,
    anchor: 'middle',
    x: stageW / 2,
    yCenter: y + pad + (i + 0.5) * oldLh,
  }));
  const s0 = g.startSec + 0.9;
  const widths = oldRowsTxt.map((r) => measure(r, 'Georgia', oldPx) + 8);
  const totalW = widths.reduce((a, b) => a + b, 0) || 1;
  const sDur = 0.45 * clamp(totalW / 300, 0.7, 2) * markSpeedOf(measure.motion);
  let acc = 0;
  const strikes = oldRowsTxt.map((_r, i) => {
    const t0 = s0 + (acc / totalW) * sDur;
    acc += widths[i];
    const t1 = s0 + (acc / totalW) * sDur;
    return { x: stageW / 2 - widths[i] / 2, y: oldRows[i].yCenter + oldPx * 0.05, w: widths[i], t0: Number(t0.toFixed(3)), t1: Number(t1.toFixed(3)) };
  });
  const typeStart = s0 + sDur + 0.15;
  const appearAll = typewriterSteps(newRowsTxt.join(' '), typeStart, TYPE_STEP_SEC, TYPE_MAX_TOTAL_SEC);
  let ci = 0;
  const newRows: GraphicTextRow[] = newRowsTxt.map((r, i) => {
    const appear = Array.from(r).map(() => appearAll[ci++] ?? typeStart);
    ci += 1;
    return {
      text: r,
      font: 'League Gothic',
      fontPx: newPx,
      letterSpacingEm: sp,
      color: DOC_GRAPHIC_COLORS.dateGold,
      anchor: 'middle',
      x: stageW / 2,
      yCenter: y + pad + oldRowsTxt.length * oldLh + gap + (i + 0.5) * newLh,
      charAppear: appear,
    };
  });
  applyTextMotion(newRows, measure.motion);
  return { panel: { x, y, w, h }, oldRows, newRows, strikes };
}

// ---------------------------------------------------------------------------------------------------
// Rubber stamp
// ---------------------------------------------------------------------------------------------------

/**
 * A tick or a cross on a stamp. The poster fonts have no ✓ / ✕ glyph, so they are drawn as shapes (the same in the
 * editor and in the export); "×" (the multiplication sign) is in the fonts and stays a letter.
 */
export type StampMark = 'check' | 'cross';

export interface StampLayout {
  cx: number;
  cy: number;
  /** Unscaled box and text size (stage px). */
  w: number;
  h: number;
  fontPx: number;
  text: string;
  angle: number;
  impactSec: number;
  /** The drawn tick or cross: its kind, its size and how far its centre is from the stamp's centre (unscaled) */
  mark?: { kind: StampMark; size: number; dx: number };
  /** How far the text's centre is from the stamp's centre (unscaled; 0 without a mark) */
  textDx?: number;
  /** How it comes in (the design's; absent = it drops and shakes) */
  motion?: 'drop' | 'press' | 'fade';
}

const STAMP_CHECK_RE = /[✓✔☑]/u;
const STAMP_CROSS_RE = /[✕✗✘✖❌❎]/u;

/** The stamp's text without its tick or cross, and which one it had (the first one found). */
export function splitStampMark(raw: string): { mark: StampMark | null; text: string } {
  const str = String(raw || '');
  const check = str.search(STAMP_CHECK_RE);
  const cross = str.search(STAMP_CROSS_RE);
  const mark: StampMark | null =
    check < 0 && cross < 0 ? null : cross < 0 || (check >= 0 && check < cross) ? 'check' : 'cross';
  const text = str
    .replace(new RegExp(`${STAMP_CHECK_RE.source}|${STAMP_CROSS_RE.source}`, 'gu'), ' ')
    .replace(/\uFE0F/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { mark, text };
}

/** Thick stroke from a to b (a quad), stretched by `ext` at both ends so two strokes join without a notch. */
function strokeQuad(ax: number, ay: number, bx: number, by: number, thick: number, ext: number): Array<[number, number]> {
  const len = Math.hypot(bx - ax, by - ay) || 1;
  const ux = (bx - ax) / len;
  const uy = (by - ay) / len;
  const nx = (-uy * thick) / 2;
  const ny = (ux * thick) / 2;
  const sx = ax - ux * ext;
  const sy = ay - uy * ext;
  const ex = bx + ux * ext;
  const ey = by + uy * ext;
  return [
    [sx + nx, sy + ny],
    [ex + nx, ey + ny],
    [ex - nx, ey - ny],
    [sx - nx, sy - ny],
  ];
}

/** The tick or cross as polygons, `size` px square around (cx, cy). */
export function stampMarkPolygons(kind: StampMark, size: number, cx: number, cy: number): Array<Array<[number, number]>> {
  const t = size * 0.17;
  const P = (x: number, y: number): [number, number] => [cx + x * size, cy + y * size];
  if (kind === 'check') {
    const a = P(-0.42, 0.02);
    const b = P(-0.12, 0.34);
    const c = P(0.45, -0.36);
    return [strokeQuad(a[0], a[1], b[0], b[1], t, t * 0.35), strokeQuad(b[0], b[1], c[0], c[1], t, t * 0.35)];
  }
  const d = 0.38;
  const p1 = P(-d, -d);
  const p2 = P(d, d);
  const p3 = P(d, -d);
  const p4 = P(-d, d);
  return [strokeQuad(p1[0], p1[1], p2[0], p2[1], t, 0), strokeQuad(p3[0], p3[1], p4[0], p4[1], t, 0)];
}

export function layoutStamp(g: StampGraphic, stageW: number, stageH: number, measure: DocGraphicMeasure): StampLayout {
  const isV = stageW < stageH;
  const split = splitStampMark(g.text);
  const text = posterEs(officialSloganOnCard(split.text), measure);
  let fontPx = isV ? 36 : 46;
  const sp = 0.06;
  const maxW = stageW * (isV ? 0.78 : 0.5);
  // The mark is as tall as the capitals; with text beside it, a small gap between them
  const markW = (px: number) => (split.mark ? px * 0.95 + (text ? px * 0.28 : 0) : 0);
  const textW = (px: number) => (text ? measure(text, 'League Gothic', px) + text.length * sp * px : 0) + markW(px);
  if (textW(fontPx) > maxW) fontPx = Math.max(18, (fontPx * maxW) / textW(fontPx));
  const w = textW(fontPx) + 30;
  const h = fontPx * 1.2 + 16;
  const cx = (clamp(Number(g.placed?.xPct ?? g.xPct ?? (isV ? 50 : 64)), 0, 100) / 100) * stageW;
  const cy = (clamp(Number(g.placed?.yPct ?? g.yPct ?? (isV ? 40 : 38)), 0, 100) / 100) * stageH;
  const out: StampLayout = { cx, cy, w, h, fontPx, text, angle: -9, impactSec: g.startSec + 0.22 };
  if (measure.motion && measure.motion.stamp !== 'drop') out.motion = measure.motion.stamp;
  if (split.mark) {
    const size = fontPx * 0.95;
    const inner = textW(fontPx);
    // The mark goes first (on the left), the text after it; the whole is centred in the stamp
    out.mark = { kind: split.mark, size, dx: -inner / 2 + size / 2 };
    out.textDx = text ? -inner / 2 + markW(fontPx) + (inner - markW(fontPx)) / 2 : 0;
  }
  return out;
}

/** Scale, offset and opacity of the stamp at `t`: it drops from 1.9x, lands, shakes and settles. */
export function stampPose(s: StampLayout, t: number): { scale: number; dx: number; dy: number; alpha: number } {
  const start = s.impactSec - 0.22;
  if (s.motion === 'press' || s.motion === 'fade') {
    // Pressed down softly (a little bigger, settling) or simply appearing, with no shake
    if (t < start) return { scale: s.motion === 'press' ? 1.25 : 1, dx: 0, dy: 0, alpha: 0 };
    const p = clamp((t - start) / (s.motion === 'press' ? 0.3 : 0.4), 0, 1);
    const e = 1 - (1 - p) * (1 - p);
    return { scale: s.motion === 'press' ? 1.25 - 0.25 * e : 1, dx: 0, dy: 0, alpha: 0.88 * e };
  }
  if (t < start) return { scale: 1.9, dx: 0, dy: 0, alpha: 0 };
  if (t < s.impactSec) {
    const p = (t - start) / 0.22;
    return { scale: 1.9 - 0.95 * p * p, dx: 0, dy: 0, alpha: 0.35 + 0.53 * p };
  }
  const SHAKE = [
    [3, -2],
    [-2, 2],
    [2, 1],
    [-1, -1],
  ];
  const k = Math.floor((t - s.impactSec) / 0.045);
  if (k < SHAKE.length) return { scale: k === 0 ? 0.97 : 1, dx: SHAKE[k][0], dy: SHAKE[k][1], alpha: 0.88 };
  return { scale: 1, dx: 0, dy: 0, alpha: 0.88 };
}

/** Moments the stamp changes pose (the export writes one static event per moment). */
export function stampPoseTimes(s: StampLayout): number[] {
  const start = s.impactSec - 0.22;
  const out: number[] = [];
  if (s.motion === 'press' || s.motion === 'fade') {
    const dur = s.motion === 'press' ? 0.3 : 0.4;
    for (let i = 0; i <= 10; i++) out.push(start + (dur * i) / 10);
    return out.map((n) => Number(n.toFixed(3)));
  }
  for (let i = 0; i < 7; i++) out.push(start + (0.22 * i) / 7);
  for (let k = 0; k <= 4; k++) out.push(s.impactSec + k * 0.045);
  return out.map((n) => Number(n.toFixed(3)));
}

// ---------------------------------------------------------------------------------------------------
// Archive source credit (one small neutral line in the top right corner)
// ---------------------------------------------------------------------------------------------------

/** Opacity of the credit text on top of the dark pill backdrop and common fades. */
export const SOURCE_CREDIT_OPACITY = 0.96;

export interface SourceCreditLayout {
  row: GraphicTextRow;
  box: { x: number; y: number; w: number; h: number; r: number };
  opacity: number;
}

/**
 * High-contrast dark pill with crisp white text for a real archive image ("Library of Congress · 1931") in the
 * top-right corner (16:9: 3.5% from top, 3% from right; 9:16: 12% from top, under the TikTok / Shorts top bar)
 * so it stays clearly legible over both bright maps/engravings and dark scenes.
 */
export const SOURCE_CREDIT_BG_OPACITY = 0.56;
export const SOURCE_CREDIT_BORDER_OPACITY = 0.22;

export function layoutSourceCredit(
  g: SourceCreditGraphic,
  stageW: number,
  stageH: number,
  measure: DocGraphicMeasure
): SourceCreditLayout {
  const isV = stageW < stageH;
  const font: DocGraphicFontName = 'Courier New';
  // Canonical 9:16 vertical safe zones (top >= 15%, right >= 14%, left >= 4%) including border stroke;
  // 16:9 stays cleanly in the top-right corner (top 3.5%, right 3%).
  const borderPad = Math.max(1.5, stageH * 0.0016);
  const leftMin = stageW * (isV ? 0.04 : 0.02) + borderPad;
  const rightMargin = stageW * (isV ? 0.14 : 0.03) + borderPad;
  const topMargin = stageH * (isV ? 0.15 : 0.035) + borderPad;
  const maxBoxW = Math.min(stageW * (isV ? 0.66 : 0.46), Math.max(100, stageW - leftMin - rightMargin));
  let text = String(g.text || '').replace(/\s+/g, ' ').trim();
  let fontPx = stageH * 0.028;
  let padX = fontPx * 0.55;
  const w0 = measure(text, font, fontPx);
  if (w0 + padX * 2 > maxBoxW) {
    const scale = maxBoxW / Math.max(1, w0 + padX * 2);
    fontPx = Math.max(stageH * 0.019, fontPx * scale);
    padX = fontPx * 0.55;
  }
  const maxTextW = Math.max(fontPx * 4, maxBoxW - padX * 2);
  const fits = (s: string) => measure(s, font, fontPx) <= maxTextW + 1e-6;
  if (!fits(text)) {
    const cut = text.lastIndexOf(' · ');
    const rawTail = cut > 0 ? text.slice(cut) : '';
    // Keep suffix only if it is a short date/year tail that fits comfortably inside maxTextW
    const tail = rawTail && rawTail.length <= 16 && fits(`AAAA…${rawTail}`) ? rawTail : '';
    const head = Array.from(tail ? text.slice(0, cut) : text);
    while (head.length > 4 && !fits(`${head.join('').trimEnd()}…${tail}`)) head.pop();
    text = `${head.join('').trimEnd()}…${tail}`;
  }
  const w = measure(text, font, fontPx);
  const padY = fontPx * 0.34;
  const boxW = Math.min(maxBoxW, w + padX * 2);
  const boxH = fontPx * 1.2 + padY * 2;
  const boxX = Math.max(leftMin, stageW - rightMargin - boxW);
  const boxY = topMargin;
  return {
    row: {
      text,
      font,
      fontPx: Number(fontPx.toFixed(3)),
      letterSpacingEm: 0,
      color: '#ffffff',
      anchor: 'start',
      x: Number((boxX + padX).toFixed(3)),
      yCenter: Number((boxY + boxH / 2).toFixed(3)),
    },
    box: {
      x: Number(boxX.toFixed(3)),
      y: Number(boxY.toFixed(3)),
      w: Number(boxW.toFixed(3)),
      h: Number(boxH.toFixed(3)),
      r: Number((fontPx * 0.28).toFixed(3)),
    },
    opacity: SOURCE_CREDIT_OPACITY,
  };
}

// ---------------------------------------------------------------------------------------------------
// Finding graphics in the narration and the research
// ---------------------------------------------------------------------------------------------------

export interface TimedCaptionLike {
  start: number;
  end: number;
  text: string;
  /** Timeline second at which each word of `text` starts. */
  wordStarts?: number[];
}

interface TimedToken {
  word: string;
  at: number;
  end: number;
  offset: number;
}

function buildTokenStream(captions: TimedCaptionLike[]): { text: string; tokens: TimedToken[] } {
  const tokens: TimedToken[] = [];
  let text = '';
  const sorted = [...captions].filter((c) => c && String(c.text || '').trim()).sort((a, b) => a.start - b.start);
  for (const c of sorted) {
    const words = String(c.text).split(/\s+/).filter(Boolean);
    const starts =
      Array.isArray(c.wordStarts) && c.wordStarts.length === words.length
        ? c.wordStarts
        : words.map((_, i) => c.start + ((c.end - c.start) * i) / Math.max(1, words.length));
    words.forEach((w, i) => {
      if (text) text += ' ';
      tokens.push({
        word: w,
        at: Number(starts[i]),
        end: i + 1 < words.length ? Number(starts[i + 1]) : c.end,
        offset: text.length,
      });
      text += w;
    });
  }
  return { text, tokens };
}

function tokenAtOffset(tokens: TimedToken[], offset: number): TimedToken | null {
  let found: TimedToken | null = null;
  for (const t of tokens) {
    if (t.offset <= offset) found = t;
    else break;
  }
  return found;
}

const MONTHS = 'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre';
const MONTHS_EN = 'January|February|March|April|May|June|July|August|September|October|November|December';
const MONTH_NUMBER: Record<string, number> = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, setiembre: 9,
  octubre: 10, noviembre: 11, diciembre: 12, january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};
/**
 * Month abbreviations that read the same in Spanish and English; January, April, August and December do not
 * (ENE/JAN, ABR/APR, AGO/AUG, DIC/DEC), so those dates show the year alone.
 */
const UNIVERSAL_MONTH: Record<number, string> = { 2: 'FEB', 3: 'MAR', 5: 'MAY', 6: 'JUN', 7: 'JUL', 9: 'SEPT', 10: 'OCT', 11: 'NOV' };

/** A date that reads the same in every language: "SEPT 2001", or the year alone ("1513"); BC years as "−500". */
export function universalDateText(year: string | number, month?: string | number | null, bc = false): string {
  const y = String(year || '').trim();
  if (!y) return '';
  const yearText = bc ? `−${y}` : y;
  const mNum = typeof month === 'number' ? month : MONTH_NUMBER[String(month || '').toLowerCase()] || 0;
  const abbr = UNIVERSAL_MONTH[mNum];
  return abbr ? `${abbr} ${yearText}` : yearText;
}

export interface DateCardSuggestion {
  startSec: number;
  line1: string;
  line2: string;
  spoken: string;
  /** The opening triad ("Año 1513, Darién, Panamá." / "1928, London, England."). */
  opening?: boolean;
}

/**
 * Dates and places spoken in the narration, as date card suggestions: the opening triad
 * ("Año 1513, Darién, Panamá."), full dates ("29 de septiembre de 1513") and years that open a
 * sentence ("En 1520, ..."). Cards are kept at least `minGapSec` apart.
 */
export function detectDateCardSuggestions(
  captions: TimedCaptionLike[],
  opts: {
    skipBeforeSec?: number;
    minGapSec?: number;
    max?: number;
    legacy?: boolean;
    /**
     * Documentaries created after the language selector: dates written so they read the same in every
     * language ("SEPT 2001", "1513"), and English narration is searched too.
     */
    neutral?: boolean;
    /** English narration with the classic cards ("July 6, 1971", "1962", "500 BC") */
    english?: boolean;
  } = {}
): DateCardSuggestion[] {
  const { text, tokens } = buildTokenStream(captions);
  if (!text) return [];
  const neutral = Boolean(opts.neutral);
  const english = Boolean(opts.english);
  const found: Array<DateCardSuggestion & { prio: number }> = [];
  const isBc = (s?: string) => Boolean(s && /antes|B\.?\s?C\.?/i.test(s));
  const bc = (s?: string) => (isBc(s) ? ' A. C.' : '');
  const yearText = (year: string, era?: string) =>
    neutral ? universalDateText(year, null, isBc(era)) : english ? `${year}${isBc(era) ? ' BC' : ''}` : `${year}${bc(era)}`;
  const push = (index: number, line1: string, line2: string, spoken: string, prio: number, opening = false) => {
    const tk = tokenAtOffset(tokens, index);
    if (!tk) return;
    found.push({
      startSec: Math.max(0, Number((tk.at - 0.1).toFixed(2))),
      line1,
      line2,
      spoken,
      prio,
      ...(opening ? { opening: true } : {}),
    });
  };
  // 1) "Año 1513, Darién, Panamá."
  const triad = /\bA[ñn]o\s+(\d{1,4})(\s+(?:antes|despu[eé]s)\s+de\s+Cristo)?\s*,\s*([^.;:?!]{3,70})[.;]/gi;
  for (const m of text.matchAll(triad)) {
    // A short place list ("Darién, Panamá"), not the start of a long sentence
    const place = m[3].trim();
    push(m.index || 0, yearText(m[1], m[2]), place.split(/\s+/).length <= 6 ? place : '', m[0], 3, true);
  }
  // 2) "29 de septiembre de 1513" / "primero de mayo de 1520"
  const full = new RegExp(
    `\\b(primero|\\d{1,2})\\s+de\\s+(${MONTHS})(?:\\s+(?:de|del\\s+a[ñn]o)\\s+(\\d{3,4})(\\s+(?:antes|despu[eé]s)\\s+de\\s+Cristo)?)?`,
    'gi'
  );
  for (const m of text.matchAll(full)) {
    if (neutral) {
      // A day without a year cannot be written the same way in every language: no card
      if (m[3]) push(m.index || 0, universalDateText(m[3], m[2], isBc(m[4])), '', m[0], 2);
      continue;
    }
    const day = /primero/i.test(m[1]) ? '1' : m[1];
    const line1 = `${day} de ${m[2]}${m[3] ? ` de ${m[3]}${bc(m[4])}` : ''}`;
    push(m.index || 0, line1, '', m[0], m[3] ? 2 : 1);
  }
  if (neutral || english) {
    // English narration (English documentaries)
    // 1) "1928, London, England." opening a sentence
    const triadEn = /(?:^|[.?!]\s+)((\d{3,4})(\s*(?:BC|B\.C\.|AD|A\.D\.))?\s*,\s*([^.;:?!]{3,70})[.;])/g;
    for (const m of text.matchAll(triadEn)) {
      const place = m[4].trim();
      const idx = (m.index || 0) + m[0].indexOf(m[1]);
      push(idx, yearText(m[2], m[3]), place.split(/\s+/).length <= 6 ? place : '', m[1], 3, true);
    }
    // 2) "September 11, 2001" / "11 September 2001" / "the 1st of May, 1520"
    const fullEn = new RegExp(
      `\\b(?:(${MONTHS_EN})\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+(\\d{3,4})|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTHS_EN}),?\\s+(\\d{3,4}))`,
      'g'
    );
    for (const m of text.matchAll(fullEn)) {
      const month = m[1] || m[3];
      const year = m[2] || m[4];
      push(m.index || 0, neutral ? universalDateText(year, month) : m[0].replace(/\s+/g, ' ').trim(), '', m[0], 2);
    }
    // 3) "In 1520," at the start of a sentence
    const yearLeadEn =
      /(?:^|[.?!]\s+)((?:In|By|From|During|Until|Since|Around|Toward|Towards)\s+(?:the\s+year\s+)?(\d{3,4})(\s*(?:BC|B\.C\.))?)\b/g;
    for (const m of text.matchAll(yearLeadEn)) {
      const idx = (m.index || 0) + m[0].indexOf(m[1]);
      // "Around 100 died…" is a count, not a year: a 3-digit number followed by a word is not a date
      if (m[2].length < 4 && !m[3] && !/^\s*[,.;:]/.test(text.slice(idx + m[1].length))) continue;
      push(idx, yearText(m[2], m[3]), '', m[1], 0);
    }
    // 4) "Between 1522 and 1523," at the start of a sentence
    const spanEn = /(?:^|[.?!]\s+)((?:Between|From)\s+(\d{3,4})\s+(?:and|to)\s+(\d{3,4}))\b/g;
    for (const m of text.matchAll(spanEn)) {
      const idx = (m.index || 0) + m[0].indexOf(m[1]);
      push(idx, `${m[2]} – ${m[3]}`, '', m[1], 0);
    }
  }
  // 3) "En 1520," at the start of a sentence (also "Durante", "Hasta", "A partir de" since v3; `legacy` is the
  // older search, used to tell which cards an earlier search already made)
  const yearLead = opts.legacy
    ? /(?:^|[.?!]\s+)((?:En|Hacia|Para|Desde)\s+(?:el\s+a[ñn]o\s+)?(\d{3,4})(\s+(?:antes|despu[eé]s)\s+de\s+Cristo)?)\b/g
    : /(?:^|[.?!]\s+)((?:En|Hacia|Para|Desde|Durante|Hasta|A\s+partir\s+de)\s+(?:el\s+a[ñn]o\s+)?(\d{3,4})(\s+(?:antes|despu[eé]s)\s+de\s+Cristo)?)\b/g;
  for (const m of text.matchAll(yearLead)) {
    const idx = (m.index || 0) + m[0].indexOf(m[1]);
    push(idx, yearText(m[2], m[3]), '', m[1], 0);
  }
  // 4) "Entre 1522 y 1523," at the start of a sentence: a span of years
  if (!opts.legacy) {
    const span = /(?:^|[.?!]\s+)((?:Entre|De)\s+(?:los\s+a[ñn]os\s+)?(\d{3,4})\s+(?:y|a)\s+(\d{3,4}))\b/g;
    for (const m of text.matchAll(span)) {
      const idx = (m.index || 0) + m[0].indexOf(m[1]);
      push(idx, `${m[2]} – ${m[3]}`, '', m[1], 0);
    }
  }
  const skipBefore = Number(opts.skipBeforeSec) || 0;
  const gap = Number(opts.minGapSec) > 0 ? Number(opts.minGapSec) : 25;
  const max = Number(opts.max) > 0 ? Number(opts.max) : 10;
  // Same moment matched twice (triad + full date): keep the richer match
  const byTime = found
    .filter((f) => f.startSec >= skipBefore)
    .sort((a, b) => a.startSec - b.startSec || b.prio - a.prio);
  const out: DateCardSuggestion[] = [];
  let lastAt = -Infinity;
  for (const f of byTime) {
    if (f.startSec - lastAt < gap) {
      const prev = out[out.length - 1];
      if (prev && Math.abs(prev.startSec - f.startSec) < 2 && f.prio > (prev as any).prio) {
        out[out.length - 1] = f;
      }
      continue;
    }
    out.push(f);
    lastAt = f.startSec;
    if (opts.legacy && out.length >= max) break;
  }
  // More dates than cards: spread over the whole narration (the first ones alone left the end without any)
  const kept =
    out.length > max
      ? Array.from({ length: max }, (_, i) => out[Math.round((i * (out.length - 1)) / Math.max(1, max - 1))])
      : out;
  return kept.map(({ startSec, line1, line2, spoken, opening }) => ({
    startSec,
    line1,
    line2,
    spoken,
    ...(opening ? { opening } : {}),
  }));
}

const foldForMatch = (s: string) =>
  String(s || '')
    .toLocaleLowerCase('es-ES')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    // Marks inside a word or a number join it, so a caption token ("didn't", "twenty-two", "1,500") and the
    // same words in a phrase fold the same way (English narration; harmless for Spanish)
    .replace(/([a-z0-9ñ])['’]([a-z0-9ñ])/g, '$1$2')
    .replace(/([a-z0-9ñ])-([a-z0-9ñ])/g, '$1$2')
    .replace(/(\d)[.,](?=\d{3}\b)/g, '$1')
    .replace(/[^a-z0-9ñ\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

/** Where the narration says a quote: start and end timeline seconds, or null when it is not spoken. */
export function findQuoteInCaptions(
  quote: string,
  captions: TimedCaptionLike[]
): { startSec: number; endSec: number } | null {
  return findSpokenInCaptions(quote, captions, { probeWords: 5, minWords: 3 });
}

/**
 * Where the narration says `phrase` (matched on its first `probeWords` words, accents and punctuation ignored).
 * When it is said more than once, the occurrence nearest to `nearSec` wins (the first one without it).
 */
export function findSpokenInCaptions(
  phrase: string,
  captions: TimedCaptionLike[],
  opts: { nearSec?: number; probeWords?: number; minWords?: number } = {}
): { startSec: number; endSec: number } | null {
  const qWords = foldForMatch(phrase);
  if (qWords.length < (opts.minWords ?? 1)) return null;
  const { tokens } = buildTokenStream(captions);
  const tWords = tokens.map((t) => foldForMatch(t.word).join(''));
  const probe = qWords.slice(0, Math.min(opts.probeWords ?? 6, qWords.length));
  let best: { startSec: number; endSec: number } | null = null;
  for (let i = 0; i + probe.length <= tWords.length; i++) {
    let ok = true;
    for (let j = 0; j < probe.length; j++) {
      if (tWords[i + j] !== probe[j]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const lastIdx = Math.min(tokens.length - 1, i + qWords.length - 1);
    const hit = { startSec: tokens[i].at, endSec: tokens[lastIdx].end };
    if (!Number.isFinite(Number(opts.nearSec))) return hit;
    if (!best || Math.abs(hit.startSec - Number(opts.nearSec)) < Math.abs(best.startSec - Number(opts.nearSec))) best = hit;
  }
  return best;
}

/**
 * Timeline second where the narration starts its closing call to the audience ("Let us know in the comments…"):
 * the last time one of `phrases` is said, and only near the end of the narration. null when it is not said.
 */
export function findClosingCallSec(
  captions: TimedCaptionLike[],
  phrases: readonly string[],
  maxBeforeEndSec: number
): number | null {
  if (!Array.isArray(captions) || captions.length === 0 || !(maxBeforeEndSec > 0)) return null;
  const narrationEnd = captions.reduce((m, c) => Math.max(m, Number(c.end) || Number(c.start) || 0), 0);
  if (!(narrationEnd > 0)) return null;
  // Only the end of the narration is looked at
  const tail = captions.filter((c) => (Number(c.end) || Number(c.start) || 0) >= narrationEnd - maxBeforeEndSec);
  let best: number | null = null;
  for (const phrase of phrases) {
    const hit = findSpokenInCaptions(phrase, tail, { nearSec: narrationEnd, probeWords: 6, minWords: 4 });
    if (!hit || hit.startSec < narrationEnd - maxBeforeEndSec) continue;
    if (best === null || hit.startSec > best) best = hit.startSec;
  }
  return best === null ? null : Number(best.toFixed(3));
}

/**
 * Cards created from the narration keep the words they were taken from (`anchorSpoken`): their times are
 * worked out again from the current subtitles, so they stay on the voice when subtitles are re-aligned.
 */
export function resolveSpokenAnchors(graphics: DocGraphic[], captions: TimedCaptionLike[]): DocGraphic[] {
  if (!captions.length) return assignNameTagSlots(graphics);
  const resolved = graphics.map((g) => {
    const anchor = g.kind === 'route_map' || g.kind === 'source_credit' ? '' : g.anchorSpoken || '';
    if (!anchor) return g;
    const hit = findSpokenInCaptions(anchor, captions, { nearSec: g.startSec });
    if (!hit) return g;
    if (g.kind === 'name_tag') {
      // The anchor is a whole phrase ("A inicios del siglo XIX, Alexander von Humboldt"): the tag enters when
      // the voice reaches the name itself, not at the first word of the phrase
      const nameHit = g.name ? findSpokenInCaptions(g.name, captions, { nearSec: hit.startSec }) : null;
      const onName = nameHit && nameHit.startSec >= hit.startSec - 0.5 && nameHit.startSec <= hit.endSec + 2;
      const at = onName && nameHit ? nameHit.startSec : hit.startSec;
      return { ...g, startSec: Number(Math.max(0, at - 0.3).toFixed(2)) };
    }
    // A stamp lands on the first word; the rest start just before it
    const lead = g.kind === 'stamp' ? 0.12 : g.kind === 'quote_card' ? 0.2 : 0.1;
    if (g.kind !== 'quote_card') return { ...g, startSec: Number(Math.max(0, hit.startSec - lead).toFixed(2)) };
    return {
      ...g,
      startSec: Number(Math.max(0, hit.startSec - 0.2).toFixed(2)),
      durationSec: Number(Math.min(15, Math.max(7, hit.endSec - hit.startSec + 3.5)).toFixed(1)),
    };
  });
  return assignNameTagSlots(resolved);
}

type PlacedOverride = NonNullable<DocGraphicBase['placed']>;
interface PctBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Rough text width when no real measure is at hand (League Gothic is narrow, Georgia / Courier wide). */
const approxGraphicMeasure: DocGraphicMeasure = (text, font, px) =>
  Array.from(String(text || '')).length * px * (String(font).includes('League') ? 0.42 : 0.56);

/** Area (percent of the frame, with a small margin) a graphic covers, with its computed placement applied. */
function graphicAreaPct(g: DocGraphic, aspect: '16:9' | '9:16', measure: DocGraphicMeasure): PctBox | null {
  const W = stageWidthFor(aspect);
  const H = DOC_GRAPHICS_STAGE_HEIGHT;
  const toPct = (x0: number, y0: number, x1: number, y1: number, pad = 6): PctBox => ({
    x0: ((x0 - pad) / W) * 100,
    y0: ((y0 - pad) / H) * 100,
    x1: ((x1 + pad) / W) * 100,
    y1: ((y1 + pad) / H) * 100,
  });
  const rowsBox = (rows: GraphicTextRow[]): PctBox | null => {
    if (!rows.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const r of rows) {
      const w = measure(r.text, r.font, r.fontPx) * (1 + (r.letterSpacingEm || 0));
      const left = r.anchor === 'middle' ? r.x - w / 2 : r.x;
      x0 = Math.min(x0, left);
      x1 = Math.max(x1, left + w);
      y0 = Math.min(y0, r.yCenter - r.fontPx * 0.6);
      y1 = Math.max(y1, r.yCenter + r.fontPx * 0.6);
    }
    return toPct(x0, y0, x1, y1, 10);
  };
  try {
    if (g.kind === 'date_card') return rowsBox(layoutDateCard(g, W, H, measure).rows);
    if (g.kind === 'quote_card') {
      const L = layoutQuoteCard(g, W, H, measure);
      return toPct(L.cx - L.w / 2, L.cy - L.h / 2, L.cx + L.w / 2, L.cy + L.h / 2, 12);
    }
    if (g.kind === 'thesis_card') {
      const P = layoutThesisCard(g, W, H, measure).panel;
      return toPct(P.x, P.y, P.x + P.w, P.y + P.h);
    }
    if (g.kind === 'stamp') {
      const L = layoutStamp(g, W, H, measure);
      // drawn a little bigger when it lands
      return toPct(L.cx - L.w * 0.6, L.cy - L.h * 0.6, L.cx + L.w * 0.6, L.cy + L.h * 0.6);
    }
    if (g.kind === 'name_tag' && !g.target) {
      const B = layoutNameTag(g, W, H, measure, aspect).box;
      return toPct(B.x, B.y, B.x + B.w, B.y + B.h);
    }
    // An archive credit (source_credit) has no area here: it always keeps its small corner and never moves
    // another graphic or keeps off faces
  } catch {
    return null;
  }
  return null;
}

/** Other places a graphic may take when its own is busy (the first is where it would normally go). */
function placementOptions(g: DocGraphic, aspect: '16:9' | '9:16'): PlacedOverride[] {
  const isV = aspect === '9:16';
  if (g.kind === 'date_card') {
    return (g.position || 'center') === 'lower_left'
      ? [{}, { position: 'center' }]
      : [{}, { position: 'lower_left' }];
  }
  if (g.kind === 'quote_card') {
    // A height set by hand (Altura in the panel) is kept
    if (Number.isFinite(Number(g.yPct))) return [{}];
    if (isV) return [{}, { yPct: 64 }, { yPct: 26 }];
    const side = g.side || 'right';
    if (side === 'center') return [{}, { yPct: 64 }, { yPct: 28 }];
    const other = side === 'right' ? 'left' : 'right';
    return [{}, { yPct: 64 }, { yPct: 28 }, { side: other }, { side: other, yPct: 64 }, { side: other, yPct: 28 }];
  }
  if (g.kind === 'name_tag') {
    // A tag pointing at a person (red line) keeps its place; the others may go to the other bottom corner
    if (g.target || isV) return [{}];
    return [{}, { side: g.slot?.side === 'right' ? 'left' : 'right' }];
  }
  if (g.kind === 'stamp') {
    return isV
      ? [{}, { xPct: 50, yPct: 16 }, { xPct: 50, yPct: 86 }, { xPct: 50, yPct: 62 }]
      : [{}, { xPct: 64, yPct: 15 }, { xPct: 36, yPct: 15 }, { xPct: 36, yPct: 38 }, { xPct: 36, yPct: 62 }, { xPct: 64, yPct: 62 }];
  }
  return [{}];
}

const pctBoxesOverlap = (a: PctBox, b: PctBox) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
const pctOverlapArea = (a: PctBox, b: PctBox) =>
  Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));

// ---------------------------------------------------------------------------------------------------
// Faces in the clips (found on the Mac with Apple's face detector): graphics keep off them
// ---------------------------------------------------------------------------------------------------

/** Faces of one clip file: the area each person's head takes during the clip, percent of the frame. */
export interface ClipFacesEntry {
  /** Frame size the detector saw (to know whether the clip has the documentary's shape). */
  w: number;
  h: number;
  /** [x0, y0, x1, y1] in percent, top-left origin, head and beard included. */
  boxes: number[][];
  at?: number;
}

/** Joins two copies of a documentary's clip faces: every file of either copy, the newer scan of each file. */
export function mergeClipFaces(
  a?: Record<string, ClipFacesEntry> | null,
  b?: Record<string, ClipFacesEntry> | null
): Record<string, ClipFacesEntry> | undefined {
  if (!a && !b) return undefined;
  const out: Record<string, ClipFacesEntry> = { ...(b || {}) };
  for (const [k, v] of Object.entries(a || {})) {
    const prev = out[k];
    if (!prev || (Number(v?.at) || 0) >= (Number(prev?.at) || 0)) out[k] = v;
  }
  return out;
}

/** A face on the timeline: a clip's head area while that clip is on screen. */
export interface FaceZone {
  t0: number;
  t1: number;
  box: PctBox;
}

/**
 * Detector output (one box per face per sampled frame) → one area per person over the whole clip. Small faces
 * (people far in the background) are left out; each box grows to take the hair, hat and beard.
 */
export function faceBoxesFromDetections(
  faces: Array<{ x0: number; y0: number; x1: number; y1: number; c?: number }>,
  opts: { minWidthPct?: number; minConfidence?: number } = {}
): number[][] {
  const minW = opts.minWidthPct ?? 4.5;
  const minC = opts.minConfidence ?? 0.5;
  const grown: PctBox[] = (Array.isArray(faces) ? faces : [])
    .filter((f) => [f.x0, f.y0, f.x1, f.y1].every((v) => Number.isFinite(Number(v))))
    .filter((f) => Number(f.x1) - Number(f.x0) >= minW && (f.c === undefined || Number(f.c) >= minC))
    .map((f) => {
      const w = Number(f.x1) - Number(f.x0);
      const h = Number(f.y1) - Number(f.y0);
      return {
        x0: clamp(Number(f.x0) - w * 0.25, 0, 100),
        y0: clamp(Number(f.y0) - h * 0.45, 0, 100),
        x1: clamp(Number(f.x1) + w * 0.25, 0, 100),
        y1: clamp(Number(f.y1) + h * 0.3, 0, 100),
      };
    });
  // The same person in several frames: boxes that touch are one area
  const groups: PctBox[] = [];
  for (const b of grown) {
    let merged = { ...b };
    for (let k = groups.length - 1; k >= 0; k--) {
      if (pctBoxesOverlap(groups[k], merged)) {
        const gk = groups[k];
        merged = { x0: Math.min(gk.x0, merged.x0), y0: Math.min(gk.y0, merged.y0), x1: Math.max(gk.x1, merged.x1), y1: Math.max(gk.y1, merged.y1) };
        groups.splice(k, 1);
      }
    }
    groups.push(merged);
  }
  return groups.slice(0, 8).map((b) => [b.x0, b.y0, b.x1, b.y1].map((v) => Math.round(v * 10) / 10));
}

/**
 * Face areas on the timeline, from each clip's saved faces. A clip whose frame does not have the documentary's
 * shape (a 16:9 shot reframed into 9:16) is skipped: its faces do not sit where the graphics are drawn.
 */
export function faceZonesForTimeline(
  clips: Array<{ start: number; end: number; fileName?: string }>,
  clipFaces: Record<string, ClipFacesEntry> | undefined | null,
  aspect: '16:9' | '9:16'
): FaceZone[] {
  if (!clipFaces || typeof clipFaces !== 'object') return [];
  const want = aspect === '9:16' ? 9 / 16 : 16 / 9;
  const out: FaceZone[] = [];
  for (const c of clips) {
    const e = c.fileName ? clipFaces[c.fileName] : undefined;
    if (!e || !Array.isArray(e.boxes) || !(Number(e.w) > 0) || !(Number(e.h) > 0)) continue;
    if (Math.abs(Number(e.w) / Number(e.h) - want) > 0.08) continue;
    for (const b of e.boxes) {
      if (!Array.isArray(b) || b.length < 4) continue;
      out.push({ t0: Number(c.start), t1: Number(c.end), box: { x0: b[0], y0: b[1], x1: b[2], y1: b[3] } });
    }
  }
  return out;
}

/**
 * Graphics on screen at the same time never cover each other, and they keep off the faces of the clips under them:
 * when one would land on another graphic or on a face, it goes to a free place (a date to the lower left or the
 * centre, a quote lower, higher or to the other side, a stamp elsewhere). Another graphic always weighs more than a
 * face; when no place is free of faces, the one that covers the least is taken. The newcomer moves first; when it
 * cannot (a thesis), the earlier one is placed elsewhere from its start.
 * Worked out on every read and never saved (the editor's viewer and the export use the same result).
 */
export function placeOverlappingGraphics(
  graphics: DocGraphic[],
  aspect: '16:9' | '9:16',
  measure: DocGraphicMeasure = approxGraphicMeasure,
  faces: FaceZone[] = []
): DocGraphic[] {
  const out = graphics.map((g) => (g.placed ? ({ ...g, placed: undefined } as DocGraphic) : g));
  const order = out
    .map((g, i) => ({ g, i }))
    .filter((x) => graphicShowsInAspect(x.g, aspect))
    .sort((a, b) => a.g.startSec - b.g.startSec);
  const placed: number[] = [];
  const timeOverlap = (a: DocGraphic, b: DocGraphic) =>
    a.startSec < graphicEndSec(b) - 0.05 && b.startSec < graphicEndSec(a) - 0.05;
  const clashes = (idx: number, cand: DocGraphic, ignore: number[] = []) => {
    const box = graphicAreaPct(cand, aspect, measure);
    if (!box) return [] as number[];
    return placed.filter((j) => {
      if (j === idx || ignore.includes(j)) return false;
      const other = out[j];
      if (!timeOverlap(cand, other)) return false;
      const ob = graphicAreaPct(other, aspect, measure);
      return !!ob && pctBoxesOverlap(box, ob);
    });
  };
  // How much face the graphic covers, weighted by how long both are on screen together
  const faceCost = (cand: DocGraphic) => {
    if (!faces.length) return 0;
    const box = graphicAreaPct(cand, aspect, measure);
    if (!box) return 0;
    const s = cand.startSec;
    const e = graphicEndSec(cand);
    let cost = 0;
    for (const f of faces) {
      const shared = Math.min(e, f.t1) - Math.max(s, f.t0);
      if (shared <= 0.05) continue;
      const a = pctOverlapArea(box, f.box);
      if (a > 0) cost += a * shared;
    }
    return cost;
  };
  const withPlaced = (g: DocGraphic, o: PlacedOverride): DocGraphic =>
    (Object.keys(o).length ? { ...g, placed: o } : { ...g, placed: undefined }) as DocGraphic;
  for (const { g, i } of order) {
    if (!graphicAreaPct(g, aspect, measure)) {
      placed.push(i);
      continue;
    }
    let chosen: DocGraphic | null = null;
    let bestCost = Infinity;
    for (const o of placementOptions(g, aspect)) {
      const cand = withPlaced(g, o);
      if (clashes(i, cand).length > 0) continue;
      const cost = faceCost(cand);
      // Another place is taken only when it clearly covers less face (a small gain is not worth the move)
      if (!chosen || cost < bestCost * 0.7) {
        chosen = cand;
        bestCost = cost;
      }
      // A graze (a corner on a hat for a moment) is fine where it is
      if (bestCost <= 20) break;
    }
    if (!chosen) {
      // The newcomer has no free place: move the earlier ones it lands on, if they have one
      const cand = withPlaced(g, {});
      const blockers = clashes(i, cand);
      const moves = new Map<number, DocGraphic>();
      for (const j of blockers) {
        const prev = out[j];
        const opts = placementOptions(prev, aspect).slice(1);
        let best: DocGraphic | null = null;
        let bestMoveCost = Infinity;
        for (const o of opts) {
          const moved = withPlaced(prev, o);
          const mb = graphicAreaPct(moved, aspect, measure);
          const cb = graphicAreaPct(cand, aspect, measure);
          if (mb && cb && pctBoxesOverlap(mb, cb)) continue;
          out[j] = moved;
          const stillClash = clashes(j, moved, [i]).length > 0;
          out[j] = prev;
          if (stillClash) continue;
          const c = faceCost(moved);
          if (c < bestMoveCost) {
            best = moved;
            bestMoveCost = c;
          }
        }
        if (best) moves.set(j, best);
      }
      moves.forEach((m, j) => {
        out[j] = m;
      });
      chosen = cand;
    }
    out[i] = chosen;
    placed.push(i);
  }
  return out;
}

/**
 * Name tags that are on screen at the same time never cover each other and each keeps its own duration:
 * the first sits on the left, the next one on the right, and further ones are stacked above on the side
 * that has fewer tags. Tags that point at a person (red line) keep their own place.
 */
export function assignNameTagSlots(graphics: DocGraphic[]): DocGraphic[] {
  const out = graphics.slice();
  const tags = out
    .map((g, i) => ({ g, i }))
    .filter((x): x is { g: NameTagGraphic; i: number } => x.g.kind === 'name_tag' && !x.g.target)
    .sort((a, b) => a.g.startSec - b.g.startSec);
  const active: Array<{ end: number; side: 'left' | 'right'; level: number; column: number }> = [];
  const lowestFree = (used: number[]) => {
    let n = 0;
    while (used.includes(n)) n += 1;
    return n;
  };
  for (const { g, i } of tags) {
    for (let k = active.length - 1; k >= 0; k--) if (active[k].end <= g.startSec + 0.05) active.splice(k, 1);
    const left = active.filter((a) => a.side === 'left');
    const right = active.filter((a) => a.side === 'right');
    const side: 'left' | 'right' = right.length < left.length ? 'right' : 'left';
    const slot = {
      side,
      level: lowestFree((side === 'left' ? left : right).map((a) => a.level)),
      column: lowestFree(active.map((a) => a.column)),
    };
    active.push({ end: g.startSec + g.durationSec, ...slot });
    out[i] = { ...g, slot };
  }
  return out;
}

export interface ResearchScreenQuote {
  quote: string;
  source: string;
  /**
   * The same quote in the narration's language, as the narrator says it (new documentaries keep the quote in
   * its original language on screen and write the spoken version after "||").
   */
  spoken?: string;
}

/**
 * Collects every "CITAS PARA PANTALLA" / "NUEVAS CITAS PARA PANTALLA" (or "SCREEN QUOTES")
 * block in the Deep Research dossier (including expansion rounds): one quote per line,
 * «cita» — autor, obra, año [n]. Deduplicates by quoteKey while preserving order.
 */
export function parseResearchScreenQuotes(research: string): ResearchScreenQuote[] {
  const text = String(research || '').replace(/\r\n/g, '\n');
  const headRe =
    /(?:(?:NUEVAS|ADICIONALES|EXTRA)\s+)?CITAS(?:\s+ADICIONALES)?\s+PARA\s+PANTALLA|(?:NEW\s+|ADDITIONAL\s+)?SCREEN\s+QUOTES/gi;
  const out: ResearchScreenQuote[] = [];
  const seen = new Set<string>();
  let head: RegExpExecArray | null;
  while ((head = headRe.exec(text)) !== null) {
    const rest = text.slice(head.index + head[0].length);
    const lines = rest.split('\n');
    let started = false;
    for (const raw of lines) {
      const fullLine = raw.replace(/\*\*/g, '').replace(/^\s*[-*•]\s*/, '').trim();
      if (!fullLine) {
        continue;
      }
      // «original» — Autor, año [n] || version the narration says (new documentaries)
      const [line, spokenRaw = ''] = fullLine.split(/\s*\|\|\s*/);
      // Next sub-section or section: stop this block (outer loop still finds later blocks)
      if (
        started &&
        /^(?:#+\s*)?(?:REFERENCIAS|CIFRAS\s+EN\s+CONFLICTO|\d+\.\s+[A-ZÁÉÍÓÚ]{4,}|[A-ZÁÉÍÓÚÑ ]{8,}:?$)/.test(line)
      ) {
        break;
      }
      const m = /^(?:\d+[.)]\s*)?[«"“](.+?)[»"”]\s*[—–-]+\s*(.+?)\s*$/.exec(line);
      if (!m) {
        if (started && /^(?:#|[A-ZÁÉÍÓÚÑ]{4,})/.test(line) && !/[«"“]/.test(line)) break;
        continue;
      }
      started = true;
      const quote = m[1].trim();
      const key = quoteKey(quote);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const source = m[2].replace(/(?:\s*\[\d+\])+\s*\.?\s*$/, '').replace(/[,.\s]+$/, '').trim();
      const spoken = spokenRaw
        .replace(/(?:\s*\[\d+\])+\s*\.?\s*$/, '')
        .trim()
        .replace(/^[«"“<]+|[»"”>]+$/g, '')
        .trim();
      out.push({ quote, source, ...(spoken && spoken !== quote ? { spoken } : {}) });
      if (out.length >= 18) return out;
    }
  }
  return out;
}

/** Keeps only well-formed graphics (data saved by older or newer versions of the page). */
/** A placement worked out by the editor (faces and other graphics), passed to the export as it is. */
function sanitizePlaced(p: any): DocGraphicBase['placed'] {
  const out: NonNullable<DocGraphicBase['placed']> = {};
  if (p.position === 'center' || p.position === 'lower_left') out.position = p.position;
  if (p.side === 'left' || p.side === 'right' || p.side === 'center') out.side = p.side;
  if (Number.isFinite(Number(p.xPct)) && p.xPct !== null) out.xPct = clamp(Number(p.xPct), 0, 100);
  if (Number.isFinite(Number(p.yPct)) && p.yPct !== null) out.yPct = clamp(Number(p.yPct), 0, 100);
  return out;
}

export function sanitizeDocGraphics(raw: unknown): DocGraphic[] {
  if (!Array.isArray(raw)) return [];
  const out: DocGraphic[] = [];
  for (const it of raw as any[]) {
    if (!it || typeof it !== 'object') continue;
    const startSec = Number(it.startSec);
    const durationSec = Number(it.durationSec);
    if (!Number.isFinite(startSec) || !Number.isFinite(durationSec) || durationSec <= 0) continue;
    const base = {
      id: String(it.id || newDocGraphicId(it.kind)),
      startSec: Math.max(0, startSec),
      durationSec: clamp(upgradeLegacyGraphicDuration(it.kind, durationSec), 0.5, 60),
      ...(Number(it.editedAt) > 0 ? { editedAt: Number(it.editedAt) } : {}),
      ...(it.placed && typeof it.placed === 'object' ? { placed: sanitizePlaced(it.placed) } : {}),
    };
    // Graphics still being written (empty text) are kept: they are simply not drawn (isGraphicDrawable)
    if (it.kind === 'date_card') {
      out.push({
        ...base,
        kind: 'date_card',
        line1: String(it.line1 || ''),
        line2: String(it.line2 || ''),
        position: it.position === 'lower_left' ? 'lower_left' : 'center',
        ...(it.anchorSpoken ? { anchorSpoken: String(it.anchorSpoken) } : {}),
      });
    } else if (it.kind === 'quote_card') {
      out.push({
        ...base,
        kind: 'quote_card',
        quote: String(it.quote || ''),
        highlight: String(it.highlight || ''),
        source: String(it.source || ''),
        ...(it.plainSource ? { plainSource: true } : {}),
        side: it.side === 'left' || it.side === 'center' ? it.side : 'right',
        ...(Number.isFinite(Number(it.yPct)) && it.yPct !== null && it.yPct !== '' ? { yPct: clamp(Number(it.yPct), 15, 85) } : {}),
        ...(it.anchorSpoken ? { anchorSpoken: String(it.anchorSpoken) } : {}),
      });
    } else if (it.kind === 'route_map' && Array.isArray(it.points)) {
      out.push({
        ...base,
        kind: 'route_map',
        aspect: it.aspect === '9:16' ? '9:16' : '16:9',
        points: it.points
          .filter((p: any) => Number.isFinite(Number(p?.xPct)) && Number.isFinite(Number(p?.yPct)))
          .map((p: any) => ({ xPct: clamp(Number(p.xPct), 0, 100), yPct: clamp(Number(p.yPct), 0, 100) })),
        icon: it.icon === 'arrow' || it.icon === 'dot' ? it.icon : 'ship',
        label: String(it.label || ''),
        ...(String(it.startLabel || '').trim() ? { startLabel: String(it.startLabel) } : {}),
        ...(Number(it.drawSec) > 0 ? { drawSec: Number(it.drawSec) } : {}),
        ...(Array.isArray(it.places) ? { places: it.places.map((p: any) => String(p || '')).filter(Boolean).slice(0, 4) } : {}),
        ...(Number(it.clipNumber) > 0 ? { clipNumber: Number(it.clipNumber) } : {}),
        ...(it.anchorClip === true ? { anchorClip: true } : {}),
      });
    } else if (it.kind === 'circle_mark' && Number.isFinite(Number(it.xPct)) && Number.isFinite(Number(it.yPct))) {
      out.push({
        ...base,
        kind: 'circle_mark',
        aspect: it.aspect === '9:16' ? '9:16' : '16:9',
        xPct: clamp(Number(it.xPct), 0, 100),
        yPct: clamp(Number(it.yPct), 0, 100),
        rPct: clamp(Number(it.rPct) || 9, 2, 45),
        ...(it.anchorSpoken ? { anchorSpoken: String(it.anchorSpoken) } : {}),
      });
    } else if (it.kind === 'name_tag') {
      const tgt =
        it.target && Number.isFinite(Number(it.target.xPct)) && Number.isFinite(Number(it.target.yPct))
          ? { xPct: clamp(Number(it.target.xPct), 0, 100), yPct: clamp(Number(it.target.yPct), 0, 100) }
          : null;
      const tagName = String(it.name || '');
      const tagRole = String(it.role || '');
      const minDur = nameTagMinTotalDurationSec({ name: tagName, role: tagRole });
      out.push({
        ...base,
        durationSec: clamp(Math.max(base.durationSec, minDur), 0.5, 60),
        kind: 'name_tag',
        name: tagName,
        role: tagRole,
        ...(normalizeTradeIcon(it.icon) ? { icon: normalizeTradeIcon(it.icon) as TradeIcon } : {}),
        target: tgt,
        ...(tgt ? { targetAspect: it.targetAspect === '9:16' ? '9:16' : '16:9' } : {}),
        ...(it.anchorSpoken ? { anchorSpoken: String(it.anchorSpoken) } : {}),
      });
    } else if (it.kind === 'thesis_card') {
      out.push({
        ...base,
        kind: 'thesis_card',
        oldText: String(it.oldText || ''),
        newText: String(it.newText || ''),
        ...(it.anchorSpoken ? { anchorSpoken: String(it.anchorSpoken) } : {}),
      });
    } else if (it.kind === 'stamp') {
      out.push({
        ...base,
        kind: 'stamp',
        text: String(it.text || ''),
        ...(Number.isFinite(Number(it.xPct)) ? { xPct: clamp(Number(it.xPct), 0, 100) } : {}),
        ...(Number.isFinite(Number(it.yPct)) ? { yPct: clamp(Number(it.yPct), 0, 100) } : {}),
        ...(it.anchorSpoken ? { anchorSpoken: String(it.anchorSpoken) } : {}),
      });
    } else if (it.kind === 'source_credit') {
      out.push({
        ...base,
        kind: 'source_credit',
        text: String(it.text || '').slice(0, 160),
        ...(Number(it.clipNumber) > 0 ? { clipNumber: Number(it.clipNumber) } : {}),
      });
    }
  }
  // Exact copies (same card, same second, same text: only the id differs) are one card. Two windows open on the
  // same documentary once created the Stage 8 cards twelve times over.
  const seenCopies = new Set<string>();
  const unique = out.filter((g) => {
    const { id: _id, editedAt: _editedAt, ...rest } = g as any;
    const sig = JSON.stringify(rest);
    if (seenCopies.has(sig)) return false;
    seenCopies.add(sig);
    return true;
  });
  return unique.sort((a, b) => a.startSec - b.startSec);
}

/** Same graphic, ignoring when it was last stamped. */
export function docGraphicContentSig(g: DocGraphic): string {
  const { editedAt: _e, placed: _p, slot: _s, ...rest } = g as any;
  return JSON.stringify(rest);
}

const MAX_DELETED_GRAPHIC_IDS = 600;

/** "id|ms" deletion marks → id → newest deletion time. */
export function deletedGraphicIdsMap(list?: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const raw of Array.isArray(list) ? list : []) {
    const s = String(raw || '');
    const cut = s.lastIndexOf('|');
    const id = cut > 0 ? s.slice(0, cut) : s;
    const ms = cut > 0 ? Number(s.slice(cut + 1)) || 0 : 0;
    if (!id) continue;
    if (!out.has(id) || (out.get(id) as number) < ms) out.set(id, ms);
  }
  return out;
}

function deletedGraphicIdsList(map: Map<string, number>): string[] {
  return Array.from(map.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_DELETED_GRAPHIC_IDS)
    .map(([id, ms]) => `${id}|${ms}`);
}

/**
 * Joins two copies of a documentary's "created by itself" state: keys already placed in either copy stay placed,
 * deletions in either copy stay deleted. `a` (the newer save) decides `off` and `datesSig`.
 */
export function mergeDocGraphicsAuto(a?: DocGraphicsAutoState | null, b?: DocGraphicsAutoState | null): DocGraphicsAutoState | undefined {
  if (!a && !b) return undefined;
  const x = a || {};
  const y = b || {};
  const union = <T,>(p?: T[], q?: T[]) => Array.from(new Set([...(p || []), ...(q || [])]));
  const deleted = deletedGraphicIdsMap(y.deletedIds);
  deletedGraphicIdsMap(x.deletedIds).forEach((ms, id) => {
    if (!deleted.has(id) || (deleted.get(id) as number) < ms) deleted.set(id, ms);
  });
  const out: DocGraphicsAutoState = { ...y, ...x };
  if (!x.datesSig && y.datesSig) out.datesSig = y.datesSig;
  if (x.quoteKeys || y.quoteKeys) out.quoteKeys = union(x.quoteKeys, y.quoteKeys);
  if (x.screenKeys || y.screenKeys) out.screenKeys = union(x.screenKeys, y.screenKeys);
  if (x.routeClips || y.routeClips) out.routeClips = union(x.routeClips, y.routeClips);
  if (x.routeFiles || y.routeFiles) out.routeFiles = union(x.routeFiles, y.routeFiles);
  if (x.openingDateCard || y.openingDateCard) out.openingDateCard = true;
  if (deleted.size) out.deletedIds = deletedGraphicIdsList(deleted);
  else delete out.deletedIds;
  return out;
}

/**
 * Joins two copies of a documentary's graphics list. A copy saved by a page that did not know some graphics yet
 * cannot wipe them: every graphic of either copy is kept, the newer `editedAt` wins between two versions of the same
 * graphic (`a`, the newer save, on a tie), and a graphic deleted on purpose (`deletedIds`) after its last change
 * stays deleted.
 */
export function mergeDocGraphicsLists(a: unknown, b: unknown, deletedIds?: string[]): DocGraphic[] {
  const listA = Array.isArray(a) ? (a as any[]) : [];
  const listB = Array.isArray(b) ? (b as any[]) : [];
  const deleted = deletedGraphicIdsMap(deletedIds);
  const byId = new Map<string, any>();
  const order: string[] = [];
  const withoutId: any[] = [];
  for (const it of [...listA, ...listB]) {
    if (!it || typeof it !== 'object') continue;
    if (!it.id) {
      withoutId.push(it);
      continue;
    }
    const id = String(it.id);
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, it);
      order.push(id);
    } else if ((Number(it.editedAt) || 0) > (Number(prev.editedAt) || 0)) {
      byId.set(id, it);
    }
  }
  const kept = order
    .map((id) => byId.get(id))
    .filter((it) => {
      const delAt = deleted.get(String(it.id));
      return delAt === undefined || (Number(it.editedAt) || 0) > delAt;
    });
  return sanitizeDocGraphics([...kept, ...withoutId]);
}

// ---------------------------------------------------------------------------------------------------
// Stage 8 "ON-SCREEN GRAPHICS" block: names, theses and stamps tied to exact words of the narration
// ---------------------------------------------------------------------------------------------------

export const SCREEN_GRAPHICS_BLOCK_START = '=== ON-SCREEN GRAPHICS ===';
export const SCREEN_GRAPHICS_BLOCK_END = '=== END ON-SCREEN GRAPHICS ===';

export interface ScreenGraphicPlanItem {
  kind: 'name' | 'thesis' | 'stamp';
  /** Exact words of the Spanish narration the graphic lands on. */
  spoken: string;
  /** name: the name · thesis: the old idea · stamp: its text */
  a: string;
  /** name: the role · thesis: what really happened */
  b?: string;
}

export function screenPlanKey(it: ScreenGraphicPlanItem): string {
  return `${it.kind}|${quoteKey(it.spoken)}`;
}

/**
 * Splits Gemini's Stage 8 answer into the clip prompts (`body`, what the prompt parser reads) and the
 * on-screen graphics block that follows the last clip (`items`).
 */
export function splitScreenGraphicsBlock(raw: string): { body: string; items: ScreenGraphicPlanItem[]; designParts?: string[] } {
  const text = String(raw || '');
  const startRe = /^[ \t>*#_]*={2,}\s*ON-SCREEN GRAPHICS\s*={2,}[ \t*_]*$/im;
  const sm = startRe.exec(text);
  if (!sm) return { body: text, items: [] };
  const after = text.slice(sm.index + sm[0].length);
  const endRe = /^[ \t>*#_]*={2,}\s*END ON-SCREEN GRAPHICS\s*={2,}[ \t*_]*$/im;
  const em = endRe.exec(after);
  const block = em ? after.slice(0, em.index) : after;
  const rest = em ? after.slice(em.index + em[0].length) : '';
  const items: ScreenGraphicPlanItem[] = [];
  // The documentary's graphics design (docGraphicsDesign.ts reads these fields)
  let designParts: string[] | undefined;
  const clean = (v: string) => String(v || '').replace(/[*_`]/g, '').replace(/^["«“]+|["»”]+$/g, '').trim();
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*[-*•]\s*/, '').trim();
    const parts = line.split('|').map((p) => clean(p));
    const tag = (parts[0] || '').toUpperCase();
    if (tag === 'DESIGN' && parts.length >= 9 && !designParts) {
      designParts = parts;
    } else if (tag === 'NAME' && parts.length >= 3 && parts[1] && parts[2]) {
      items.push({ kind: 'name', spoken: parts[1], a: parts[2], b: parts[3] || '' });
    } else if (tag === 'THESIS' && parts.length >= 4 && parts[1] && (parts[2] || parts[3])) {
      items.push({ kind: 'thesis', spoken: parts[1], a: parts[2], b: parts[3] });
    } else if (tag === 'STAMP' && parts.length >= 3 && parts[1] && parts[2]) {
      items.push({ kind: 'stamp', spoken: parts[1], a: parts[2] });
    }
  }
  return {
    body: `${text.slice(0, sm.index).trimEnd()}${rest ? `\n${rest}` : ''}`,
    items: items.slice(0, 48),
    ...(designParts ? { designParts } : {}),
  };
}

/** Keeps every moment of earlier answers (Stage 8 may come in batches) and adds the new ones. */
export function mergeScreenPlans(prev: ScreenGraphicPlanItem[], next: ScreenGraphicPlanItem[]): ScreenGraphicPlanItem[] {
  const seen = new Set<string>();
  const out: ScreenGraphicPlanItem[] = [];
  for (const it of [...(Array.isArray(prev) ? prev : []), ...(Array.isArray(next) ? next : [])]) {
    if (!it || !it.spoken) continue;
    const k = screenPlanKey(it);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Sound effects of the graphics (synthesized: the same samples in the viewer and in the export)
// ---------------------------------------------------------------------------------------------------

export type GraphicSfxKind = 'type' | 'thud' | 'whoosh' | 'scribble' | 'stamp';

export interface GraphicSfxEvent {
  t: number;
  kind: GraphicSfxKind;
  variant: number;
  gain: number;
}

/** Default level of the graphics' sounds (percentage of the synthesized level). */
export const DEFAULT_GRAPHICS_SFX_VOLUME_PCT = 45;

/** Every sound the graphics make, in timeline seconds. */
export function docGraphicSfxEvents(
  graphics: DocGraphic[],
  aspect: '16:9' | '9:16',
  measure: DocGraphicMeasure
): GraphicSfxEvent[] {
  const stageW = stageWidthFor(aspect);
  const stageH = DOC_GRAPHICS_STAGE_HEIGHT;
  const out: GraphicSfxEvent[] = [];
  const ticks = (rows: GraphicTextRow[], end: number) => {
    let n = 0;
    for (const r of rows) {
      if (!r.charAppear) continue;
      let prev = -1;
      Array.from(r.text).forEach((ch, i) => {
        const at = r.charAppear![i];
        if (/\s/.test(ch) || !(at < end)) return;
        // Word by word (the design's animation): one key per word
        if (Math.abs(at - prev) < 0.002) return;
        prev = at;
        out.push({ t: at, kind: 'type', variant: n++ % 3, gain: 0.9 });
      });
    }
  };
  for (const g of graphics) {
    if (!graphicShowsInAspect(g, aspect) || !isGraphicDrawable(g)) continue;
    // The archive credit comes and goes in silence
    if (g.kind === 'source_credit') continue;
    const end = graphicEndSec(g);
    if (g.kind === 'date_card') {
      ticks(layoutDateCard(g, stageW, stageH, measure).rows, end);
    } else if (g.kind === 'quote_card') {
      out.push({ t: g.startSec + 0.02, kind: 'thud', variant: 0, gain: 0.6 });
      const hl = layoutQuoteCard(g, stageW, stageH, measure).highlights;
      if (hl.length && hl[0].t0 < end) out.push({ t: hl[0].t0, kind: 'scribble', variant: 0, gain: 0.45 });
    } else if (g.kind === 'route_map') {
      const r = layoutRoute(g, stageW, stageH, measure.motion);
      if (r) out.push({ t: Math.max(g.startSec, r.drawStart - 0.1), kind: 'whoosh', variant: 0, gain: 0.8 });
    } else if (g.kind === 'circle_mark') {
      out.push({ t: layoutCircleMark(g, stageW, stageH, measure.motion).t0, kind: 'scribble', variant: 1, gain: 0.7 });
    } else if (g.kind === 'name_tag') {
      out.push({ t: g.startSec + 0.02, kind: 'thud', variant: 1, gain: 0.55 });
      ticks(layoutNameTag(g, stageW, stageH, measure, aspect).rows, end);
    } else if (g.kind === 'thesis_card') {
      const L = layoutThesisCard(g, stageW, stageH, measure);
      out.push({ t: g.startSec + 0.02, kind: 'thud', variant: 0, gain: 0.55 });
      if (L.strikes.length && L.strikes[0].t0 < end) out.push({ t: L.strikes[0].t0, kind: 'scribble', variant: 2, gain: 0.65 });
      ticks(L.newRows, end);
    } else if (g.kind === 'stamp') {
      // (a stamp that simply appears makes no thump)
      if (measure.motion?.stamp !== 'fade') out.push({ t: layoutStamp(g, stageW, stageH, measure).impactSec, kind: 'stamp', variant: 0, gain: measure.motion?.stamp === 'press' ? 0.6 : 1 });
    }
  }
  return out.filter((e) => Number.isFinite(e.t) && e.t >= 0).sort((a, b) => a.t - b.t);
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One sound effect as mono samples (-1..1). Deterministic: same samples everywhere. */
export function synthGraphicSfx(kind: GraphicSfxKind, variant: number, sampleRate: number): Float32Array {
  const sr = Math.max(8000, Math.round(sampleRate));
  const dur = kind === 'type' ? 0.085 : kind === 'thud' ? 0.26 : kind === 'whoosh' ? 0.9 : kind === 'scribble' ? 0.45 : 0.34;
  const n = Math.max(1, Math.round(dur * sr));
  const out = new Float32Array(n);
  const rnd = mulberry32(1000 + variant * 77 + kind.length * 13);
  const noise = () => rnd() * 2 - 1;
  const lpCoef = (fc: number) => 1 - Math.exp((-2 * Math.PI * fc) / sr);
  let lp1 = 0;
  let lp2 = 0;
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let v = 0;
    if (kind === 'type') {
      // Old mechanical typewriter key: the typebar's metal slug hits the paper on the platen (bright crack plus
      // a dull knock from the rubber roller), the bar rings for an instant, and the key linkage clatters back a
      // few hundredths later. Three variants so a run of letters does not sound like one sample on repeat.
      const vi = variant % 3;
      const x = noise();
      // Tuned low and dry: most of the hit is the dull knock on the roller, the crack is kept under ~3 kHz and
      // the metal barely rings (it dies in a few milliseconds instead of tailing off).
      lp1 += lpCoef(3000) * (x - lp1);
      lp2 += lpCoef(700) * (lp1 - lp2);
      const crack = (x - lp1) * Math.exp(-t / 0.0015) * 0.22 + (lp1 - lp2) * Math.exp(-t / 0.0045) * 1.5;
      phase += (2 * Math.PI * (105 + [0, 12, -9][vi]) * (0.6 + 0.4 * Math.exp(-t / 0.012))) / sr;
      const knock = Math.sin(phase) * Math.exp(-t / 0.016) * 1.25;
      const ringA = [640, 720, 580][vi];
      const ringB = [1480, 1650, 1340][vi];
      const ring =
        Math.sin(2 * Math.PI * ringA * t) * Math.exp(-t / 0.006) * 0.2 +
        Math.sin(2 * Math.PI * ringB * t + 0.7) * Math.exp(-t / 0.003) * 0.1;
      const backAt = [0.04, 0.046, 0.035][vi];
      const tb = t - backAt;
      const back = tb >= 0 ? (lp1 - lp2) * Math.exp(-tb / 0.003) * 0.4 : 0;
      v = crack + knock + ring + back;
    } else if (kind === 'thud' || kind === 'stamp') {
      const f0 = kind === 'stamp' ? 115 : 95 + variant * 8;
      const f1 = kind === 'stamp' ? 45 : 55;
      const f = f1 + (f0 - f1) * Math.exp(-t / 0.05);
      phase += (2 * Math.PI * f) / sr;
      v = Math.sin(phase) * Math.exp(-t / (kind === 'stamp' ? 0.08 : 0.07));
      const x = noise();
      lp1 += lpCoef(kind === 'stamp' ? 4000 : 1200) * (x - lp1);
      const crack = kind === 'stamp' ? (x - lp1) * Math.exp(-t / 0.006) * 0.9 : lp1 * Math.exp(-t / 0.02) * 0.6;
      v += crack;
    } else if (kind === 'whoosh') {
      const p = t / dur;
      const fc = 400 + 2200 * Math.sin(Math.PI * p);
      const x = noise();
      lp1 += lpCoef(fc) * (x - lp1);
      lp2 += lpCoef(fc * 0.35) * (lp1 - lp2);
      v = (lp1 - lp2) * Math.pow(Math.sin(Math.PI * p), 1.5) * 2.2;
    } else {
      // scribble: pen strokes (bandpassed noise pulsing ~14 times a second)
      const p = t / dur;
      const x = noise();
      lp1 += lpCoef(4500) * (x - lp1);
      lp2 += lpCoef(1800) * (lp1 - lp2);
      const strokes = Math.pow(0.5 + 0.5 * Math.sin(2 * Math.PI * (12 + variant * 2) * t), 2);
      v = (lp1 - lp2) * strokes * Math.min(1, p * 12) * Math.min(1, (1 - p) * 6) * 2.5;
    }
    out[i] = v;
  }
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(out[i]));
  const target = kind === 'type' ? 0.5 : kind === 'thud' ? 0.7 : kind === 'whoosh' ? 0.45 : kind === 'scribble' ? 0.32 : 0.7;
  const k = peak > 0 ? target / peak : 0;
  for (let i = 0; i < n; i++) out[i] *= k;
  return out;
}

/** All the graphics' sounds laid on one mono track starting at timeline 0 (used by the export). */
export function renderGraphicSfxTrack(events: GraphicSfxEvent[], sampleRate: number, volumePct: number): Float32Array {
  const sr = Math.max(8000, Math.round(sampleRate));
  const vol = Math.max(0, Math.min(100, Number(volumePct))) / 100;
  const lastT = events.length ? events[events.length - 1].t + 1.2 : 0;
  const out = new Float32Array(Math.max(1, Math.ceil(lastT * sr)));
  const cache = new Map<string, Float32Array>();
  for (const ev of events) {
    const key = `${ev.kind}|${ev.variant}`;
    let smp = cache.get(key);
    if (!smp) {
      smp = synthGraphicSfx(ev.kind, ev.variant, sr);
      cache.set(key, smp);
    }
    const at = Math.round(ev.t * sr);
    const g = vol * ev.gain;
    for (let i = 0; i < smp.length && at + i < out.length; i++) out[at + i] += smp[i] * g;
  }
  for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, out[i]));
  return out;
}
