// Trailers — how the documentary's ONE design (Etapa 12, 12/13/2026) dresses the pieces only trailers have: the
// black cards between blocks and the years of a «Línea del tiempo». Shared by the render (server/viralTrailer.ts,
// libass) and the page's preview (the Etapa 12 «Tráileres» part), so both draw the same thing. Without a design
// the cards and years keep their classic look (League Gothic in #F6F1E9, the cards fading in with a slow push).
import { VIRAL_REF_CAP_ASS, viralFontById, type ViralFontDef, type ViralTitleAnim } from './viralStyle';
import type { DocGraphicsDesign } from './docGraphicsDesign';

/** The classic colour of the cards and years (before the Etapa 12, the same in every trailer) */
export const TRAILER_CLASSIC_TEXT_HEX = '#F6F1E9';

export interface TrailerTextLook {
  font: ViralFontDef;
  /** The black cards' letters (the design's «Papel») */
  cardHex: string;
  /** The years (the design's «Destacado», as the dates of the graphics) */
  yearHex: string;
  /** How a card comes in (the design's title animation) */
  cardAnim: ViralTitleAnim;
  /** The cards' letters' size next to the usual one (the design's trailer part) */
  cardScale: number;
}

/** The trailer's look of a documentary's design (null without one: the classic cards and years). */
export function trailerTextLookFor(design: DocGraphicsDesign | null | undefined): TrailerTextLook | null {
  if (!design) return null;
  return {
    font: viralFontById(design.posterFont),
    cardHex: design.paper.toUpperCase(),
    yearHex: design.accent.toUpperCase(),
    cardAnim: design.look.titleAnimation,
    cardScale: Number(design.formats?.trailer?.cardScale) || 1,
  };
}

/** ASS font size of `font` whose capitals are as tall as League Gothic's at `leagueSize`. */
export function trailerFontSizeFor(font: ViralFontDef | null | undefined, leagueSize: number): number {
  return font && font.id !== 'league_gothic' ? (leagueSize * VIRAL_REF_CAP_ASS) / font.capAss : leagueSize;
}

/**
 * League Gothic size of a black card: a long card fills some 70% of the frame's width, a short one stops at the
 * height ceiling. `widthFactor` is the font's width next to League Gothic's (1 for League Gothic itself).
 */
export function trailerCardLeagueSize(text: string, outW: number, outH: number, widthFactor = 1, scale = 1): number {
  const spacingEm = 0.07;
  const n = Array.from(String(text || '')).length;
  // League Gothic capitals measure about 0.24 em; 0.28 leaves room for a line of wide letters
  return Math.min(outH * 0.13 * scale, (outW * 0.82) / (n * 0.28 * widthFactor + Math.max(0, n - 1) * spacingEm));
}

/**
 * How a black card comes in, from the design's title animation: its fade, and over `inMs` a start in size (and
 * height), place (fractions of the frame's width), blur (fraction of the letter size) or a reveal from the left.
 * After that every card keeps the slow push it always had.
 */
export interface TrailerCardMotion {
  fadeInMs: number;
  inMs: number;
  fromScale: number;
  /** Size it overshoots to before settling (bounce), at that share of `inMs` */
  peak?: { scale: number; at: number };
  fromScaleY: number;
  fromDxFrac: number;
  fromDyFrac: number;
  fromBlurEm: number;
  wipe: boolean;
}
const M = (patch: Partial<TrailerCardMotion>): TrailerCardMotion => ({
  fadeInMs: 60,
  inMs: 0,
  fromScale: 1,
  fromScaleY: 1,
  fromDxFrac: 0,
  fromDyFrac: 0,
  fromBlurEm: 0,
  wipe: false,
  ...patch,
});
const CARD_MOTIONS: Record<ViralTitleAnim, TrailerCardMotion> = {
  fade: M({}),
  words: M({ fadeInMs: 220 }),
  typewriter: M({ fadeInMs: 40 }),
  slide: M({ fadeInMs: 200, inMs: 450, fromDxFrac: -0.2 }),
  slide_right: M({ fadeInMs: 200, inMs: 450, fromDxFrac: 0.2 }),
  rise: M({ fadeInMs: 200, inMs: 450, fromDyFrac: 0.07 }),
  fall: M({ fadeInMs: 200, inMs: 450, fromDyFrac: -0.07 }),
  zoom: M({ fadeInMs: 100, inMs: 260, fromScale: 1.7 }),
  grow: M({ fadeInMs: 120, inMs: 320, fromScale: 0.35 }),
  bounce: M({ fadeInMs: 100, inMs: 380, fromScale: 0.3, peak: { scale: 1.2, at: 0.55 } }),
  unfold: M({ fadeInMs: 60, inMs: 360, fromScaleY: 0.04 }),
  wipe: M({ fadeInMs: 30, inMs: 360, wipe: true }),
  blur: M({ fadeInMs: 200, inMs: 550, fromBlurEm: 0.12 }),
};
export function trailerCardMotion(anim: ViralTitleAnim | null | undefined): TrailerCardMotion {
  return CARD_MOTIONS[(anim || 'fade') as ViralTitleAnim] || CARD_MOTIONS.fade;
}
/** The fade at the end of every card (ms) */
export const TRAILER_CARD_FADE_OUT_MS = 110;

/**
 * How a card looks `tMs` after it starts, out of `durMs` (the page's preview; the render writes the same curves as
 * ASS tags, linear as libass's \t). `scale`/`scaleY` include the slow push.
 */
export function trailerCardState(
  m: TrailerCardMotion,
  tMs: number,
  durMs: number
): { opacity: number; scale: number; scaleY: number; dxFrac: number; dyFrac: number; blurEm: number; reveal: number } {
  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  const fadeIn = m.fadeInMs > 0 ? clamp01(tMs / m.fadeInMs) : 1;
  const fadeOut = clamp01((durMs - tMs) / TRAILER_CARD_FADE_OUT_MS);
  const classic = m.inMs <= 0;
  // The slow push: 0.93 → 1.01 over the card (classic), 0.96 → 1.01 after an entrance
  const push = classic ? 0.93 + 0.08 * clamp01(tMs / Math.max(1, durMs)) : tMs <= m.inMs ? 0.96 : 0.96 + 0.05 * clamp01((tMs - m.inMs) / Math.max(1, durMs - m.inMs));
  const p = classic ? 1 : clamp01(tMs / m.inMs);
  let s = 1;
  if (!classic) {
    if (m.peak) {
      s = p < m.peak.at ? m.fromScale + (m.peak.scale - m.fromScale) * (p / m.peak.at) : m.peak.scale + (1 - m.peak.scale) * ((p - m.peak.at) / (1 - m.peak.at));
    } else s = m.fromScale + (1 - m.fromScale) * p;
  }
  const sy = classic ? 1 : m.fromScaleY + (1 - m.fromScaleY) * p;
  return {
    opacity: fadeIn * fadeOut,
    scale: push * s,
    scaleY: sy,
    dxFrac: m.fromDxFrac * (1 - p),
    dyFrac: m.fromDyFrac * (1 - p),
    blurEm: m.fromBlurEm * (1 - p),
    reveal: m.wipe ? p : 1,
  };
}
