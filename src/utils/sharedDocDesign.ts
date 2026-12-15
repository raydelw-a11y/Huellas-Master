import {
  CLASSIC_DOC_GRAPHICS_DESIGN,
  CLASSIC_GRAPHICS_MOTION,
  DEFAULT_DOC_DESIGN_FORMATS,
  docGraphicsFontById,
  docGraphicsFontTakesRole,
  normalizeDocGraphicsDesign,
  type DocGraphicsDesign,
  type DocGraphicsFontRole,
} from './docGraphicsDesign';
import { VIRAL_FONTS, VIRAL_PLAIN_STYLE, type ViralDocStyle } from './viralStyle';

// One design per documentary (Etapa 12 «Diseño», user 12/13/2026): doc.docGraphicsDesign is the ONLY source of the
// look of the documentary's 16:9 video, its Viral Clips and its trailers. Letters and colours are identical in the
// three formats, with no automatic replacements; the title's and captions' look and the graphics' animations are
// part of it too. The separate Viral Clips design (docStyle) is gone. A documentary without a design keeps the
// classic 16:9 graphics and plain white clips until it gets one.

/**
 * The Viral Clips / trailer look of a documentary's design, exactly: the title in the poster letters, «Papel» with
 * its last line in «Destacado»; the captions in the text letters, «Papel» with the word being said in «Destacado»;
 * texture, outline, shadow and animations as the design says.
 */
export function viralStyleFromDocDesign(design: DocGraphicsDesign): ViralDocStyle {
  const L = design.look;
  const known = (id: string, fallback: string) => (VIRAL_FONTS.some((f) => f.id === id) ? id : fallback);
  return {
    titleFont: known(design.posterFont, VIRAL_PLAIN_STYLE.titleFont),
    captionFont: known(design.textFont, VIRAL_PLAIN_STYLE.captionFont),
    titleColor: design.paper.toUpperCase(),
    titleAccentColor: design.accent.toUpperCase(),
    captionColor: design.paper.toUpperCase(),
    captionActiveColor: design.accent.toUpperCase(),
    texture: L.texture,
    textureAmount: L.textureAmount,
    outline: L.outline,
    shadow: L.shadow,
    titleAnimation: L.titleAnimation,
    captionAnimation: L.captionAnimation,
    titleShrink: L.titleShrink,
    captionEdge: L.captionEdge,
    source: design.source === 'gemini' ? 'gemini' : 'manual',
    reason: design.reason || '',
  };
}

/**
 * The look a documentary's clips and trailers are drawn with: its design's (the only source since the Etapa 12);
 * `style` (the plain look) only while it has none. `_locked` is no longer used: the padlock is the design's own.
 */
export function viralStyleWithDocDesign(style: ViralDocStyle, design: DocGraphicsDesign | null | undefined, _locked = false): ViralDocStyle {
  return design ? viralStyleFromDocDesign(design) : style;
}

/** True when the clips' look comes from the documentary's design (always, once it has one) */
export function viralTitleFollowsDocDesign(design: DocGraphicsDesign | null | undefined, _locked = false): boolean {
  return Boolean(design);
}

/**
 * The gancho's words in a documentary with a design: the poster letters, the closing word in «Papel» and the year
 * in the corner in «Destacado» (as the dates of the graphics), exactly. Null = the usual look.
 */
export function hookWordsLook(design: DocGraphicsDesign | null | undefined): { posterFont: string; wordHex: string; yearHex: string } | null {
  if (!design) return null;
  return { posterFont: design.posterFont, wordHex: design.paper.toUpperCase(), yearHex: design.accent.toUpperCase() };
}

const hexMix = (a: string, b: string, t: number): string => {
  const p = (h: string) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(h || '').trim());
    const n = m ? parseInt(m[1], 16) : 0;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const x = p(a);
  const y = p(b);
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
};

/**
 * A documentary's old Viral Clips design as its ONE design (the Etapa 12 migration, 12/13/2026): the title's letters
 * as the poster letters, the captions' as the text letters (also the name tags'), the title's colour as «Papel»,
 * its accent as «Destacado», a pale tone of it as the highlighter; the tape and the red ink the usual ones (as the
 * clips' graphics already had them). Texture, outline, shadow and animations come along, so the clips stay as they
 * were. Clips with plain white letters (no design at all): null.
 */
export function docGraphicsDesignFromViralStyle(style: ViralDocStyle | null | undefined): DocGraphicsDesign | null {
  if (!style) return null;
  const P = VIRAL_PLAIN_STYLE;
  const same = (a: string, b: string) => String(a || '').toUpperCase() === String(b || '').toUpperCase();
  if (
    style.titleFont === P.titleFont &&
    style.captionFont === P.captionFont &&
    same(style.titleColor, P.titleColor) &&
    same(style.titleAccentColor, P.titleAccentColor) &&
    same(style.captionColor, P.captionColor) &&
    same(style.captionActiveColor, P.captionActiveColor)
  )
    return null;
  const C = CLASSIC_DOC_GRAPHICS_DESIGN;
  const takes = (id: string, role: DocGraphicsFontRole) => docGraphicsFontTakesRole(docGraphicsFontById(id), role);
  const pick = (role: DocGraphicsFontRole, ids: string[], classic: string) => ids.find((id) => takes(id, role)) || classic;
  // The colour the eye reads as the design's accent: the title's last line, else the word being said
  const accent = !same(style.titleAccentColor, style.titleColor) ? style.titleAccentColor : style.captionActiveColor;
  return normalizeDocGraphicsDesign({
    posterFont: pick('poster', [style.titleFont], C.posterFont),
    textFont: pick('text', [style.captionFont, style.titleFont], C.textFont),
    accent,
    paper: style.titleColor,
    tape: C.tape,
    mark: C.mark,
    highlight: hexMix(accent, '#FFFFFF', 0.5),
    look: {
      texture: style.texture,
      textureAmount: style.textureAmount,
      outline: style.outline,
      shadow: style.shadow,
      titleAnimation: style.titleAnimation,
      titleShrink: style.titleShrink,
      captionAnimation: style.captionAnimation,
      captionEdge: style.captionEdge,
    },
    motion: CLASSIC_GRAPHICS_MOTION,
    formats: DEFAULT_DOC_DESIGN_FORMATS,
    reason: style.reason || '',
    source: style.source === 'gemini' ? 'gemini' : 'hand',
  });
}

/** The design the graphics take inside a documentary's Viral Clips and trailers: the documentary's one (one design). */
export function viralClipsGraphicsDesign(docDesign: DocGraphicsDesign | null | undefined, _clipsStyle?: ViralDocStyle | null): DocGraphicsDesign | null {
  return docDesign || null;
}
