import {
  CLASSIC_DOC_GRAPHICS_DESIGN,
  docGraphicsFontById,
  docGraphicsFontTakesRole,
  normalizeDocGraphicsDesign,
  type DocGraphicsDesign,
  type DocGraphicsFontRole,
} from './docGraphicsDesign';
import { VIRAL_PLAIN_STYLE, VIRAL_TITLE_FONTS, viralLuminance, type ViralDocStyle } from './viralStyle';

// One design per documentary (user, 12/06/2026: "un solo diseño por documental", the graphics one as the source).
// The documentary's graphics design (colours + fonts, Gemini's choice, editable in the editor's Gráficos tab)
// also dresses the Viral Clips title and the gancho's words; each keeps its own format (template, texture,
// animation, 9:16 sizes). A documentary without that design keeps exactly the look it had.

/**
 * The Viral Clips look of a documentary with a graphics design: the title takes the design's poster letters,
 * its "Papel" colour and, for the title's last line, its "Destacado" colour (the colour dates have in the
 * graphics); the captions' words take "Papel" and the word being said "Destacado". Caption letters, texture,
 * outline, shadow and animations stay the clips' own. A design fixed with the padlock in Viral Clips is not touched.
 */
export function viralStyleWithDocDesign(style: ViralDocStyle, design: DocGraphicsDesign | null | undefined, locked = false): ViralDocStyle {
  if (!design || locked) return style;
  const titleFont = VIRAL_TITLE_FONTS.some((f) => f.id === design.posterFont) ? design.posterFont : style.titleFont;
  // Over moving pictures the title needs light letters: a dark "Papel" falls back to the highlighter colour
  const titleColor = viralLuminance(design.paper) >= 0.45 ? design.paper : viralLuminance(design.highlight) >= 0.45 ? design.highlight : style.titleColor;
  const titleAccentColor = viralLuminance(design.accent) >= 0.18 ? design.accent : viralLuminance(design.mark) >= 0.18 ? design.mark : style.titleAccentColor;
  // Captions too (12/11/2026, user: each documentary with its clips and trailers in one design — graphics,
  // captions, texts): the words in "Papel" and the word being said in "Destacado", as Video 33's clips had
  const captionColor = viralLuminance(design.paper) >= 0.45 ? design.paper : viralLuminance(design.highlight) >= 0.45 ? design.highlight : style.captionColor;
  const captionActiveColor =
    viralLuminance(design.accent) >= 0.18 && design.accent.toUpperCase() !== captionColor.toUpperCase()
      ? design.accent
      : viralLuminance(design.mark) >= 0.18
        ? design.mark
        : style.captionActiveColor;
  return {
    ...style,
    titleFont,
    titleColor: titleColor.toUpperCase(),
    titleAccentColor: titleAccentColor.toUpperCase(),
    captionColor: captionColor.toUpperCase(),
    captionActiveColor: captionActiveColor.toUpperCase(),
  };
}

/** True when the clips' title letters and colours come from the documentary's graphics design */
export function viralTitleFollowsDocDesign(design: DocGraphicsDesign | null | undefined, locked = false): boolean {
  return Boolean(design) && !locked;
}

/**
 * The gancho's words in a documentary with a graphics design: the poster letters, the closing word in "Papel"
 * and the year in the corner in "Destacado" (as the dates of the graphics). Null = the usual look.
 */
export function hookWordsLook(design: DocGraphicsDesign | null | undefined): { posterFont: string; wordHex: string; yearHex: string } | null {
  if (!design) return null;
  const light = (hex: string, min: number) => viralLuminance(hex) >= min;
  return {
    posterFont: design.posterFont,
    wordHex: (light(design.paper, 0.45) ? design.paper : light(design.highlight, 0.45) ? design.highlight : '#FAF8F4').toUpperCase(),
    yearHex: (light(design.accent, 0.18) ? design.accent : light(design.paper, 0.45) ? design.paper : '#FAF8F4').toUpperCase(),
  };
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
 * The other way round (12/12/2026, user: in Video 74's clip the graphics «no tienen el mismo diseño del título y
 * los captions»): a documentary WITHOUT a graphics design whose Viral Clips have their own design. Only inside
 * the clips, the graphics then take that design — the title's letters for the poster rows (dates, stamps, the
 * thesis answer), the captions' letters for the name tags and, where they suit running text, for the text rows;
 * the title's colour as "Papel", its accent as "Destacado" and a pale tone of it as the highlighter. The tape
 * and the red ink stay the usual ones. The documentary itself (editor, 16:9 export) keeps its look, and so do
 * clips with plain white letters (no design at all): null.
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
  const takes = (id: string, role: DocGraphicsFontRole) => docGraphicsFontTakesRole(docGraphicsFontById(id), role, true);
  const pick = (role: DocGraphicsFontRole, ids: string[], classic: string) => ids.find((id) => takes(id, role)) || classic;
  // The colour the eye reads as the design's accent: the title's last line, else the word being said
  const accent = !same(style.titleAccentColor, style.titleColor) ? style.titleAccentColor : style.captionActiveColor;
  return normalizeDocGraphicsDesign({
    posterFont: pick('poster', [style.titleFont], C.posterFont),
    textFont: pick('text', [style.captionFont, style.titleFont], C.textFont),
    nameFont: pick('name', [style.captionFont, style.titleFont], C.nameFont),
    accent,
    paper: style.titleColor,
    tape: C.tape,
    mark: C.mark,
    highlight: hexMix(accent, '#FFFFFF', 0.5),
    source: 'clips',
  });
}

/** The design the graphics take inside a documentary's Viral Clips: its own graphics design, else the clips' one. */
export function viralClipsGraphicsDesign(docDesign: DocGraphicsDesign | null | undefined, clipsStyle: ViralDocStyle | null | undefined): DocGraphicsDesign | null {
  return docDesign || docGraphicsDesignFromViralStyle(clipsStyle);
}
