import React, { useEffect, useMemo, useRef } from 'react';
import { VIRAL_TITLE_LOOK } from '../utils/viralTitle';
import {
  VIRAL_REF_CAP_ASS,
  viralFontById,
  viralTitleEntrance,
  viralTitleEntranceState,
  viralTextureStrength,
  viralTitleLineStepFactor,
  viralTitleWordLines,
  viralTitleUnderPasses,
  viralUnderInkHex,
  viralPatternTexture,
  type ViralDocStyle,
  type ViralFontDef,
  type ViralTexture,
  type ViralTitleWordDraw,
  type ViralTitleWordState,
} from '../utils/viralStyle';
import {
  measureViralTextWidth100,
  useViralFontTick,
  viralFontCssFamily,
  viralFontCssWeight,
  viralFontMetrics,
  type ViralFontMetrics,
} from '../utils/viralFonts';

// Preview of the Viral Clips title when the documentary has its own design: the font, colours, outline,
// shadow, texture and entrance animation the Mac draws for the exported clip (server/viralTitleArt.ts).
// Sizes follow the height of the capitals, as in the render. The texture is a CSS mask, so its specks do not
// fall on the same spots as in the final video — the look is the same, the pattern is not.

export interface ViralStyledTitleLayout {
  fontPx: number;
  /** The size in title units: the League Gothic ASS font size whose capitals are as tall */
  unit: number;
  lineStepPx: number;
  capPx: number;
  /** First line's capitals top to the last line's baseline */
  textHeightPx: number;
  metrics: ViralFontMetrics;
}

/** Sizes the render would give these lines in a frame of this size (same rules as server/viralTitleArt.ts). */
export function viralStyledTitleLayout(
  font: ViralFontDef,
  wordLines: ViralTitleWordDraw[][],
  frameW: number,
  frameH: number,
  maxTextWFrac: number,
  maxFontHFrac: number
): ViralStyledTitleLayout {
  const L = VIRAL_TITLE_LOOK;
  const metrics = viralFontMetrics(font);
  const unitPerPx = metrics.capEm / VIRAL_REF_CAP_ASS;
  const maxFontPx = (frameH * maxFontHFrac) / unitPerPx;
  let widest = 0;
  for (const line of wordLines) {
    const w = measureViralTextWidth100(font, line.map((x) => x.text).join(' '), L.spacing * 100 * unitPerPx);
    if (w > widest) widest = w;
  }
  const fontPx =
    widest > 0 && frameW > 0 ? Math.max(4, Math.min(maxFontPx, (100 * frameW * maxTextWFrac) / widest)) : maxFontPx;
  const unit = fontPx * unitPerPx;
  const lineStepPx = L.lineStep * viralTitleLineStepFactor(font) * unit;
  const capPx = fontPx * metrics.capEm;
  return {
    fontPx,
    unit,
    lineStepPx,
    capPx,
    textHeightPx: Math.max(0, wordLines.length - 1) * lineStepPx + capPx,
    metrics,
  };
}

const svgMask = (size: number, filter: string): string =>
  `url("data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns='http://www.w3.org/2000/svg' width='${size}' height='${size}'><filter id='n' x='0' y='0' width='100%' height='100%'>${filter}</filter><rect width='100%' height='100%' filter='url(#n)'/></svg>`
  )}")`;
const alphaRow = (slope: number, offset: number) =>
  `<feColorMatrix values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 ${slope.toFixed(2)} ${offset.toFixed(2)}'/>`;

/** CSS mask that wears the letters like the render's texture does. `amount`: the texture's strength (see viralTextureStrength; 0.5 is the first design's wear). */
function textureMaskStyle(texture: ViralTexture, amount: number, unit: number): React.CSSProperties {
  if (texture === 'none' || amount <= 0) return {};
  const a = Math.max(0, Math.min(1, amount));
  // Regular patterns: the same sizes the render uses (see viralPatternTexture), drawn with gradients
  const pattern = viralPatternTexture(texture, a);
  if (pattern) {
    const P = Math.max(1.2, unit * pattern.period);
    const cut = (v: number) => `${Math.max(0.1, v).toFixed(2)}px`;
    if (texture === 'halftone') {
      const R = unit * pattern.radius;
      const image = `radial-gradient(circle at 50% 50%, transparent ${cut(R)}, #000 ${cut(R + 0.5)})`;
      const size = `${P.toFixed(2)}px ${P.toFixed(2)}px`;
      return { WebkitMaskImage: image, maskImage: image, WebkitMaskSize: size, maskSize: size };
    }
    const G = unit * pattern.gap;
    const dir = texture === 'lines' ? 'to bottom' : '135deg';
    const image = `repeating-linear-gradient(${dir}, transparent 0px, transparent ${cut(G)}, #000 ${cut(G)}, #000 ${P.toFixed(2)}px)`;
    return { WebkitMaskImage: image, maskImage: image };
  }
  if (texture === 'cracked' || texture === 'dust') {
    // Thin lines and small specks. The tile is drawn at about the size it is shown at (twice, for sharp
    // screens): a big tile scaled down would smear them away, and one stretched would fatten them.
    const tileUnits = texture === 'cracked' ? 3.4 : 2.4;
    const cssPx = Math.max(24, unit * tileUnits);
    const S = Math.max(96, Math.min(720, Math.round(cssPx * 2)));
    const perUnit = S / tileUnits; // tile pixels in a title unit
    const noise = (cellUnits: number, octaves: number, seed: number) =>
      `<feTurbulence type='fractalNoise' baseFrequency='${(1 / Math.max(2, cellUnits * perUnit)).toFixed(4)}' numOctaves='${octaves}' seed='${seed}' stitchTiles='stitch'/>`;
    let made = '';
    if (texture === 'cracked') {
      // Cracks: where a smooth noise crosses its middle value, for two noises of different sizes (the render
      // does the same: see "cracked" in server/viralTitleArt.ts). `share` of the letters goes to each family
      // of cracks; a crack is never thinner than about a tile pixel, or a small title would show none.
      // 3.6: how often this noise sits at its middle value (measured in the browser).
      const crack = (cellUnits: number, seed: number, result: string) => {
        const cellPx = Math.max(2, cellUnits * perUnit);
        const share = Math.min(0.09, Math.max((1.2 + 7 * a) / 108, 1.2 / cellPx));
        const k = 3.6 / (2 * share);
        return (
          noise(cellUnits, 2, seed) +
          `<feColorMatrix values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 ${k.toFixed(2)} 0 0 0 ${(0.5 - 0.5 * k).toFixed(2)}'/>` +
          `<feComponentTransfer result='${result}'><feFuncA type='table' tableValues='1 0 1'/></feComponentTransfer>`
        );
      };
      made = crack(0.26, 13, 'a') + crack(0.13, 17, 'b') + `<feComposite in='a' in2='b' operator='in'/>`;
    } else {
      // Specks: the highest spots of a noise, small ones and a few larger. `share` of the letters is eaten
      // (the render's own odds); the level a noise passes that seldom was measured in the browser.
      const specks = (cellUnits: number, share: number, seed: number, result: string) => {
        const level = 0.579 - 0.0313 * Math.log(Math.max(0.0005, share));
        return noise(cellUnits, 1, seed) + alphaRow(-40, 40 * level + 0.5).replace('/>', ` result='${result}'/>`);
      };
      made =
        specks(0.08, 0.9 * (0.01 + 0.07 * a), 21, 's') +
        specks(0.16, 0.004 + 0.02 * a, 29, 'b') +
        `<feComposite in='s' in2='b' operator='in'/>`;
    }
    const image = svgMask(S, made);
    const shown = `${cssPx.toFixed(0)}px`;
    return { WebkitMaskImage: image, maskImage: image, WebkitMaskSize: shown, maskSize: shown };
  }
  const pits = (strength: number, result: string) =>
    `<feTurbulence type='fractalNoise' baseFrequency='0.75' numOctaves='2' seed='7'/>` +
    alphaRow(-13, 11.96 - 3.9 * strength).replace('/>', ` result='${result}'/>`);
  let filter = '';
  let size = 260;
  let sizeUnits = 1.84;
  if (texture === 'worn') {
    filter = pits(a, 'p');
  } else if (texture === 'grain') {
    size = 200;
    sizeUnits = 1.1;
    filter = `<feTurbulence type='fractalNoise' baseFrequency='1.25' numOctaves='1' seed='4'/>` + alphaRow(-1.2 * a, 1 + 0.42 * a);
  } else if (texture === 'scratched') {
    size = 320;
    sizeUnits = 2.4;
    filter =
      `<feTurbulence type='fractalNoise' baseFrequency='0.006 0.6' numOctaves='2' seed='3'/>` +
      alphaRow(-30, 27.9 - 12 * a).replace('/>', ` result='h'/>`) +
      `<feTurbulence type='fractalNoise' baseFrequency='0.7 0.008' numOctaves='2' seed='9'/>` +
      alphaRow(-30, 28.5 - 12 * a).replace('/>', ` result='v'/>`) +
      `<feComposite in='h' in2='v' operator='in'/>`;
  } else if (texture === 'stone') {
    size = 320;
    sizeUnits = 2.6;
    filter =
      `<feTurbulence type='fractalNoise' baseFrequency='0.11' numOctaves='3' seed='11'/>` +
      alphaRow(-16, 14.4 - 5.44 * a).replace('/>', ` result='c'/>`) +
      pits(a * 0.45, 'p') +
      `<feComposite in='c' in2='p' operator='in'/>`;
  } else if (texture === 'ink') {
    size = 320;
    sizeUnits = 3;
    filter =
      `<feTurbulence type='fractalNoise' baseFrequency='0.03' numOctaves='2' seed='5'/>` +
      alphaRow(-2.2 * a, 1 + 1.1 * a).replace('/>', ` result='b'/>`) +
      pits(a * 0.25, 'p') +
      `<feComposite in='b' in2='p' operator='in'/>`;
  }
  if (!filter) return {};
  const image = svgMask(size, filter);
  const px = `${Math.max(24, unit * sizeUnits).toFixed(0)}px`;
  return { WebkitMaskImage: image, maskImage: image, WebkitMaskSize: px, maskSize: px };
}

export interface ViralStyledTitleProps {
  lines: string[];
  frameW: number;
  frameH: number;
  maxTextWFrac: number;
  maxFontHFrac: number;
  /** Where the first line's capitals start, in CSS pixels from the top of the frame */
  topPx: number;
  visible: boolean;
  docStyle: ViralDocStyle;
  /** Given (the clip's current second): this title plays the design's entrance while the clip plays */
  clipSec?: number;
  /** While the clip plays, the clip's second is read every frame from here */
  playing?: boolean;
  getClipSec?: () => number;
  /** Someone else moves the words (see ViralTitleStage): this only draws them and hands over their elements */
  controlled?: boolean;
  wordElsRef?: React.MutableRefObject<Array<HTMLSpanElement | null>>;
  /** Never drawn larger than this (the small line is never bigger than the opening title) */
  maxFontPx?: number;
}

/**
 * Draws one word of the title as it is at an instant: `st` is its look (null: at rest) and `glide` its travel
 * towards its place in the small line (pixels and size). `unit` is the title's size in title units.
 */
export function applyViralTitleWordState(
  el: HTMLElement | null,
  st: ViralTitleWordState | null,
  frameW: number,
  unit: number,
  glide?: { dx: number; dy: number; scale: number } | null
) {
  if (!el) return;
  const tx = (glide ? glide.dx : 0) + (st ? st.shiftFrac * frameW : 0);
  const ty = (glide ? glide.dy : 0) + (st ? st.shiftYFrac * frameW : 0);
  const sx = (glide ? glide.scale : 1) * (st ? st.scale : 1);
  const sy = sx * (st ? st.scaleY : 1);
  const moved = Math.abs(tx) > 0.01 || Math.abs(ty) > 0.01 || Math.abs(sx - 1) > 0.0005 || Math.abs(sy - 1) > 0.0005;
  el.style.opacity = st && st.opacity < 1 ? String(Number(st.opacity.toFixed(3))) : '';
  el.style.transform = moved ? `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})` : '';
  if (st && st.reveal < 1) {
    const hide = ((1 - st.reveal) * 100).toFixed(1);
    const gone = (st.reveal * 100).toFixed(1);
    // Shown from its left edge as it comes in; wiped away from its left edge as it leaves
    el.style.clipPath = st.revealFrom === 'right' ? `inset(-40% -40% -40% ${gone}%)` : `inset(-40% ${hide}% -40% -40%)`;
  } else {
    el.style.clipPath = '';
  }
  el.style.filter = st && st.blurUnits > 0 ? `blur(${(st.blurUnits * unit).toFixed(2)}px)` : '';
}

export const ViralStyledTitle: React.FC<ViralStyledTitleProps> = ({
  lines,
  frameW,
  frameH,
  maxTextWFrac,
  maxFontHFrac,
  topPx,
  visible,
  docStyle,
  clipSec,
  playing,
  getClipSec,
  controlled,
  wordElsRef,
  maxFontPx,
}) => {
  const L = VIRAL_TITLE_LOOK;
  const font = viralFontById(docStyle.titleFont);
  const fontTick = useViralFontTick(font);
  const linesKey = lines.join('\n');
  const wordLines = useMemo(() => viralTitleWordLines(lines, font.titleCase), [linesKey, font.titleCase]);
  const layout = useMemo(() => {
    const fit = viralStyledTitleLayout(font, wordLines, frameW, frameH, maxTextWFrac, maxFontHFrac);
    if (!(maxFontPx && maxFontPx > 0) || fit.fontPx <= maxFontPx) return fit;
    const k = maxFontPx / fit.fontPx;
    return {
      ...fit,
      fontPx: maxFontPx,
      unit: fit.unit * k,
      lineStepPx: fit.lineStepPx * k,
      capPx: fit.capPx * k,
      textHeightPx: fit.textHeightPx * k,
    };
  }, [font.id, wordLines, frameW, frameH, maxTextWFrac, maxFontHFrac, fontTick, maxFontPx]);
  const wordCount = wordLines.reduce((acc, l) => acc + l.length, 0);
  const ownWordEls = useRef<Array<HTMLSpanElement | null>>([]);
  const wordEls = wordElsRef || ownWordEls;
  const anim = docStyle.titleAnimation;
  const animated = typeof clipSec === 'number' && !controlled;
  const { unit, fontPx } = layout;

  // How each word looks at a clip second (the same curves as the render's filters)
  const applyAt = (t: number | null) => {
    if (controlled) return;
    for (let k = 0; k < wordCount; k++) {
      applyViralTitleWordState(wordEls.current[k], t === null ? null : viralTitleEntranceState(anim, k, wordCount, t), frameW, unit);
    }
  };
  const applyRef = useRef(applyAt);
  applyRef.current = applyAt;
  const getClipSecRef = useRef(getClipSec);
  getClipSecRef.current = getClipSec;
  const entranceEnd = useMemo(() => {
    let end = 0;
    for (let k = 0; k < wordCount; k++) {
      const e = viralTitleEntrance(anim, k, wordCount);
      end = Math.max(end, e.startSec + e.durSec);
    }
    return end;
  }, [anim, wordCount]);
  useEffect(() => {
    if (controlled) return;
    // The entrance is only played while the clip plays: paused, the title is shown whole (as it will be read)
    if (!animated || !playing || !getClipSecRef.current) {
      applyRef.current(null);
      return;
    }
    let raf = 0;
    let settled = false;
    let lastT = -1;
    let lastMoveAt = performance.now();
    const tick = () => {
      const t = getClipSecRef.current ? getClipSecRef.current() : 0;
      const now = performance.now();
      if (t !== lastT) {
        lastT = t;
        lastMoveAt = now;
      }
      // A video that is not advancing (still loading, or the phone has not let it start) shows the whole title
      const stalled = now - lastMoveAt > 350;
      // After the entrance nothing moves: touch the words again only if the clip goes back to its start
      if (t <= entranceEnd + 0.1 && !stalled) {
        applyRef.current(t);
        settled = false;
      } else if (!settled) {
        applyRef.current(null);
        settled = true;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [animated, playing, entranceEnd, anim, wordCount, unit, frameW, linesKey, controlled]);

  if (wordLines.length === 0) return null;
  const m = layout.metrics;
  // Each line is a box one font size tall; this is where its capitals start inside it
  const capTopInLine = ((1 - (m.ascentEm + m.descentEm)) / 2 + m.ascentEm - m.capEm) * fontPx;
  const colorOf = (w: ViralTitleWordDraw) => (w.accent ? docStyle.titleAccentColor : docStyle.titleColor);
  const px = (units: number) => `${(units * unit).toFixed(2)}px`;
  // What lies under the letters, drawn the way the exported clip draws it (server/viralTitleArt.ts): each
  // piece is the word again with a thick edge, blurred as a whole. No text-shadow: Chrome and Safari (iPhone)
  // do not draw it alike, and the preview showed a sharp black edge the video does not have.
  const underStyles = (color: string, otherColor: string): React.CSSProperties[] =>
    // `bord` and `blur` are the render's own numbers, in title units (the same list: viralTitleUnderPasses)
    viralTitleUnderPasses(docStyle.shadow, docStyle.outline).map((piece) => {
      const ink = viralUnderInkHex(piece.ink, color, otherColor);
      return {
        position: 'absolute',
        left: 0,
        top: 0,
        color: ink,
        WebkitTextStroke: `${px(2 * piece.bord)} ${ink}`,
        ...(piece.blur > 0 ? { filter: `blur(${px(piece.blur)})` } : {}),
        ...(piece.opacity < 1 ? { opacity: piece.opacity } : {}),
        ...(piece.dx || piece.dy ? { transform: `translate(${px(piece.dx)}, ${px(piece.dy)})` } : {}),
      };
    });
  const mask = textureMaskStyle(docStyle.texture, viralTextureStrength(docStyle.textureAmount), unit);
  const isPatternTexture = docStyle.texture === 'halftone' || docStyle.texture === 'lines' || docStyle.texture === 'hatch';
  let k = -1;
  return (
    <div
      className="absolute inset-0 z-20 pointer-events-none"
      style={{ opacity: visible ? 1 : 0, transition: 'opacity 0.25s linear' }}
      aria-hidden={!visible}
    >
      {wordLines.map((line, i) => (
        <div
          key={i}
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: `${(topPx + i * layout.lineStepPx - capTopInLine).toFixed(1)}px`,
            height: `${fontPx.toFixed(2)}px`,
            lineHeight: `${fontPx.toFixed(2)}px`,
            fontSize: `${fontPx.toFixed(2)}px`,
            fontFamily: viralFontCssFamily(font),
            fontWeight: viralFontCssWeight(font),
            fontSynthesis: 'none',
            letterSpacing: px(L.spacing),
            textAlign: 'center',
            whiteSpace: 'nowrap',
          }}
        >
          {line.map((w, j) => {
            k += 1;
            const idx = k;
            const color = colorOf(w);
            const unders = underStyles(color, w.accent ? docStyle.titleColor : docStyle.titleAccentColor);
            return (
              <React.Fragment key={j}>
                {j > 0 ? ' ' : null}
                <span
                  ref={(el) => {
                    wordEls.current[idx] = el;
                  }}
                  style={{ display: 'inline-block', position: 'relative', transformOrigin: '50% 50%' }}
                >
                  {unders.map((st, n) => (
                    <span key={n} aria-hidden style={st}>
                      {w.text}
                    </span>
                  ))}
                  <span
                    style={{
                      position: 'relative',
                      display: 'inline-block',
                      // Room for accents and tails inside the masked box (the mask cuts at the box's edge)
                      padding: '0.45em 0.2em',
                      margin: '-0.45em -0.2em',
                      color,
                      WebkitTextStroke: `${px(2 * L.inkBord)} ${color}`,
                      paintOrder: 'stroke fill',
                      ...mask,
                      // A noise texture starts at another spot on every word; a regular pattern keeps its grid
                      ...(mask.maskSize && !isPatternTexture
                        ? { WebkitMaskPosition: `${idx * 37}px ${idx * 53}px`, maskPosition: `${idx * 37}px ${idx * 53}px` }
                        : {}),
                    }}
                  >
                    {w.text}
                  </span>
                </span>
              </React.Fragment>
            );
          })}
        </div>
      ))}
    </div>
  );
};
