import React from 'react';
import { viralCaptionLineShrink } from '../utils/viralClipCuts';
import {
  VIRAL_CAPTION_ANIM,
  VIRAL_CAPTION_BOX_PAD_CAPS,
  VIRAL_CAPTION_REF_CAP_EM,
  viralCaptionDimHex,
  viralCaptionEdgeHex,
  viralCaptionEdgeSpec,
  viralCaptionSizeFactor,
  viralInkOn,
  type ViralDocStyle,
  type ViralFontDef,
} from '../utils/viralStyle';
import { viralFontCssFamily, viralFontCssWeight, viralFontMetrics } from '../utils/viralFonts';

// One caption line of a Viral Clip or trailer in the page's preview, drawn the way the export draws it
// (buildOpusClipAssSubtitles): the design's font with capitals as tall as the classic ones, its colours, edge and
// the animation of the word being said. Shared by the Viral Clips preview and the Etapa 12 «Diseño» previews
// (moved here unchanged from ViralClipsStudio, 12/13/2026).

export interface ViralCaptionLineProps {
  /** The line's words (`start` keys each word, so a new word restarts its animation) */
  chunk: Array<{ word: string; start: number }>;
  /** The word being said */
  activeIdx: number;
  style: ViralDocStyle;
  font: ViralFontDef;
  /** The documentary's 9:16 caption size in CSS pixels (its em at this frame height) */
  emBasePx: number;
  /** The design's caption size (1.3 = «XL Viral») */
  fontSizeScale: number;
}

export const ViralCaptionLine: React.FC<ViralCaptionLineProps> = ({ chunk, activeIdx, style, font, emBasePx, fontSizeScale }) => {
    // The design's captions, as the exported clip draws them (buildOpusClipAssSubtitles): its
    // font (capitals as tall as the classic ones), colours, edge and the animation of the word
    // being said
    const anim = style.captionAnimation;
    const baseEmPx = emBasePx * fontSizeScale;
    // A single word too long for the line is drawn smaller, as in the exported clip
    const emPx = baseEmPx * viralCaptionLineShrink(chunk as any, fontSizeScale);
    const grow = viralCaptionSizeFactor(font, anim);
    const capPx = emPx * VIRAL_CAPTION_REF_CAP_EM * grow;
    const capMetrics = viralFontMetrics(font);
    const fontPx = capPx / Math.max(0.2, capMetrics.capEm);
    // The edge, its blur and the shadow follow the letters' usual size (not the shrunk line's)
    const refAss = baseEmPx * 1.41 * grow;
    const edgeSpec = viralCaptionEdgeSpec(style.captionEdge);
    const edge = Math.max(0.3, refAss * edgeSpec.bord);
    const edgeBlur = refAss * edgeSpec.blur;
    const drop = refAss * edgeSpec.shadow;
    const edgeHex = viralCaptionEdgeHex(style.captionEdge, style.captionColor);
    const baseColor = style.captionColor;
    const activeColor = style.captionActiveColor;
    const dimColor = viralCaptionDimHex(baseColor);
    const A = VIRAL_CAPTION_ANIM;
    const px = (v: number) => `${v.toFixed(2)}px`;
    // Where the letters stand inside a word's box (lines are 1.25 font sizes tall): the render
    // leans and stretches a word from there
    const lineEm = 1.25;
    const baselinePct =
      (((lineEm - (capMetrics.ascentEm + capMetrics.descentEm)) / 2 + capMetrics.ascentEm) / lineEm) * 100;
    const fromBaseline = `50% ${Math.max(40, Math.min(100, baselinePct)).toFixed(1)}%`;
        return (
      <div
        className="px-3 py-1.5 text-center leading-tight flex flex-wrap items-center justify-center gap-y-0.5"
        style={{
          fontSize: `${fontPx.toFixed(1)}px`,
          fontFamily: viralFontCssFamily(font),
          fontWeight: viralFontCssWeight(font),
          fontSynthesis: 'none',
          columnGap: '0.3em',
        }}
      >
        <style>{`@keyframes viralCapPop{0%{transform:scale(1)}43%{transform:scale(1.26)}100%{transform:scale(1.14)}}@keyframes viralCapSingleMove{0%{transform:scale(1.16)}37%{transform:scale(1)}100%{transform:scale(1)}}@keyframes viralCapSingleInk{0%{color:var(--vc-active)}37%{color:var(--vc-active)}100%{color:var(--vc-base)}}@keyframes viralCapReveal{0%{transform:scale(${A.revealFrom})}100%{transform:scale(1)}}`}</style>
        {chunk.map((w, idx) => {
          const isActive = idx === activeIdx;
          let color = baseColor;
          let strokeHex = edgeHex;
          let strokeW = edge;
          let withEdge = true;
          let glow = false;
          let underlined = false;
          // How the word moves (its letters and what lies under them alike)
          let motion: React.CSSProperties = {};
          // Only for the letters themselves
          let ink: React.CSSProperties = {};
          if (anim === 'fill' && idx < activeIdx) color = activeColor;
          if (anim === 'dim' && !isActive) color = dimColor;
          // "reveal": the words not said yet keep their place but are not shown
          const hidden = anim === 'reveal' && idx > activeIdx;
          if (isActive) {
            if (anim === 'box') {
              const pad = capPx * VIRAL_CAPTION_BOX_PAD_CAPS;
              withEdge = false;
              color = viralInkOn(activeColor);
              ink = {
                background: activeColor,
                borderRadius: px(pad * 0.9),
                boxShadow: `0 0 0 ${px(pad * 0.55)} ${activeColor}`,
              };
            } else if (anim === 'underline') {
              color = activeColor;
              underlined = true;
            } else if (anim === 'pop') {
              color = activeColor;
              motion = { animation: 'viralCapPop 0.21s ease-out forwards' };
            } else if (anim === 'single') {
              motion = { animation: 'viralCapSingleMove 0.3s linear forwards' };
              ink = {
                ['--vc-active' as any]: activeColor,
                ['--vc-base' as any]: baseColor,
                animation: 'viralCapSingleMove 0.3s linear forwards, viralCapSingleInk 0.3s linear forwards',
              };
            } else if (anim === 'reveal') {
              color = activeColor;
              motion = { animation: 'viralCapReveal 0.12s linear forwards' };
            } else if (anim === 'dim') {
              color = activeColor;
            } else if (anim === 'outline') {
              // The word keeps its colour; its edge grows and takes the active colour
              strokeHex = activeColor;
              strokeW = Math.max(edge * A.outlineGrow, refAss * 0.11);
            } else if (anim === 'glow') {
              color = activeColor;
              glow = true;
            } else if (anim === 'slant') {
              color = activeColor;
              motion = {
                transform: `skewX(-${((Math.atan(A.slant) * 180) / Math.PI).toFixed(2)}deg)`,
                transformOrigin: fromBaseline,
              };
            } else if (anim === 'stretch') {
              color = activeColor;
              motion = { transform: `scaleY(${A.stretchY})`, transformOrigin: fromBaseline };
            } else {
              // "highlight" and "fill"
              color = activeColor;
              motion = { transform: 'scale(1.08)' };
            }
          }
          // A blurred edge cannot be a text stroke: it is the word again underneath, with a
          // thick edge, blurred as a whole (the render blurs only the edge, never the letters)
          const softEdge = withEdge && edgeBlur > 0;
          const under = (hex: string, width: number, blur: number, opacity: number): React.CSSProperties => ({
            position: 'absolute',
            left: 0,
            top: 0,
            zIndex: 0,
            display: 'inline-block',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
            color: hex,
            WebkitTextStroke: `${px(width * 2)} ${hex}`,
            opacity,
            ...(blur > 0 ? { filter: `blur(${px(blur)})` } : {}),
            ...motion,
          });
          // "underline": the render draws the font's own line as one more piece of the word, in
          // its colour and with its edge. A line set on the letters themselves would lie hidden
          // under their edge, so it is drawn apart: its edge below the letters, the line above.
          const line: React.CSSProperties = {
            position: 'absolute',
            left: 0,
            top: 0,
            display: 'inline-block',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
            color: 'transparent',
            WebkitTextStroke: '0px transparent',
            textDecorationLine: 'underline',
            textDecorationThickness: 'from-font',
            textUnderlinePosition: 'from-font',
            textDecorationSkipInk: 'none',
            ...motion,
          };
          const ring = (r: number, hex: string) =>
            [
              [1, 0],
              [-1, 0],
              [0, 1],
              [0, -1],
              [0.71, 0.71],
              [-0.71, 0.71],
              [0.71, -0.71],
              [-0.71, -0.71],
            ]
              .map(([x, y]) => `${px(x * r)} ${px(y * r)} 0 ${hex}`)
              .join(', ');
          const letters: React.CSSProperties = {
            position: 'relative',
            zIndex: 1,
            display: 'inline-block',
            color,
            ...(withEdge && !softEdge
              ? { WebkitTextStroke: `${px(strokeW * 2)} ${strokeHex}`, paintOrder: 'stroke fill' }
              : { WebkitTextStroke: '0px transparent' }),
            textShadow:
              withEdge && drop > 0
                ? `${px(drop)} ${px(drop)} 0 rgba(0,0,0,${edgeSpec.shadowOpacity})`
                : 'none',
            ...motion,
            ...ink,
          };
          return (
            <span
              key={`${w.start}-${idx}`}
              className="uppercase"
              style={{
                position: 'relative',
                display: 'inline-block',
                visibility: hidden ? 'hidden' : 'visible',
              }}
            >
              {glow && (
                <span
                  aria-hidden
                  style={under(activeColor, edge + refAss * A.glowBord, refAss * A.glowBlur, 0.78)}
                >
                  {w.word}
                </span>
              )}
              {softEdge && (
                <span aria-hidden style={under(strokeHex, strokeW, edgeBlur, 1)}>
                  {w.word}
                </span>
              )}
              {underlined && (
                <span
                  aria-hidden
                  style={{
                    ...line,
                    zIndex: 0,
                    textDecorationColor: strokeHex,
                    textShadow: ring(strokeW, strokeHex),
                    ...(edgeBlur > 0 ? { filter: `blur(${px(edgeBlur)})` } : {}),
                  }}
                >
                  {w.word}
                </span>
              )}
              <span style={letters}>{w.word}</span>
              {underlined && (
                <span aria-hidden style={{ ...line, zIndex: 2, textDecorationColor: activeColor }}>
                  {w.word}
                </span>
              )}
            </span>
          );
        })}
      </div>
    );
};
