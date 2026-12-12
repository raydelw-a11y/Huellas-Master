import type { DocGraphicsDesign } from './docGraphicsDesign';
import { VIRAL_TITLE_FONTS, viralLuminance, type ViralDocStyle } from './viralStyle';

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
