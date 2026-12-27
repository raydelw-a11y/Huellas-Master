// Viral Clips — on-screen title drawn as images.
// The title and the "VIDEO COMPLETO EN YOUTUBE" notice use a tall condensed poster face (League Gothic,
// slightly thickened), bone-white words with the last line in gold, a soft dark shadow so they read over any
// picture, and a lightly worn "printed poster" texture. Subtitles cannot carry a texture, so the text is
// rendered to transparent PNGs (libass draws the letters, a noise mask wears them down) and laid over the
// video. The title is drawn one image per word, so the render can shrink and move each word on its own from
// the big opening title to the small line that stays on screen.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileText } from './childPriority';
import { VIRAL_TITLE_LOOK } from '../src/utils/viralTitle';
import {
  VIRAL_CLASSIC_STYLE,
  applyViralTitleCase,
  viralFontById,
  viralHexToAss,
  viralMaxFontSizeFor,
  viralTitleUnit,
  viralTitleLineStepFactor,
  viralTitleEntrance,
  viralTextureStrength,
  viralTitleUnderPasses,
  viralTitleUnderReach,
  viralUnderInkHex,
  viralPatternTexture,
  viralTitleShrinkSpec,
  VIRAL_TITLE_SLIDE_FRAC,
  VIRAL_TITLE_ZOOM_FROM,
  VIRAL_TITLE_BLUR_UNITS,
  VIRAL_TITLE_RISE_FRAC,
  VIRAL_TITLE_GROW_FROM,
  VIRAL_TITLE_BOUNCE,
  VIRAL_TITLE_UNFOLD_FROM,
  VIRAL_SHRINK_SWAP,
  VIRAL_SHRINK_MOVE,
  type ViralDocStyle,
  type ViralFontDef,
  type ViralOutline,
  type ViralShadow,
  type ViralTexture,
  type ViralTitleAnim,
  type ViralTitleShrink,
} from '../src/utils/viralStyle';

export const VIRAL_TITLE_FONT_NAME = 'League Gothic';

/** How the title's letters are drawn: the documentary's design, or the classic look when it has none. */
export interface ViralTitleDrawLook {
  font: ViralFontDef;
  /** ASS colours (&HBBGGRR&) of most of the title and of its last line */
  mainAss: string;
  accentAss: string;
  /** The same two colours as #RRGGBB (for the pieces under the letters that take one of them) */
  mainHex: string;
  accentHex: string;
  texture: ViralTexture;
  /** 0–1 (0.5 is the classic amount of wear) */
  textureAmount: number;
  outline: ViralOutline;
  shadow: ViralShadow;
}
export function viralTitleDrawLookFor(style?: ViralDocStyle | null): ViralTitleDrawLook {
  const st = style || VIRAL_CLASSIC_STYLE;
  return {
    font: viralFontById(st.titleFont),
    mainAss: viralHexToAss(st.titleColor),
    accentAss: viralHexToAss(st.titleAccentColor),
    mainHex: st.titleColor,
    accentHex: st.titleAccentColor,
    texture: st.texture,
    textureAmount: viralTextureStrength(st.textureAmount),
    outline: st.outline,
    shadow: st.shadow,
  };
}
const CLASSIC_LOOK = viralTitleDrawLookFor(null);

export interface ViralTitleArt {
  path: string;
  /** Where the image's left edge goes, from the frame's left edge (negative: it is wider than the frame so a
   *  wide shadow is not cut at the sides) */
  x: number;
  width: number;
  height: number;
  /** Rows of transparent padding above the first line of text (shadow room) */
  padTop: number;
}

/** One word of the title as its own image, with where it sits in the big title and in the small line. */
export interface ViralTitleWordArt {
  path: string;
  width: number;
  height: number;
  /** Top-left of the image in the big title; x from the frame's left edge, y from the title's top */
  bigX: number;
  bigY: number;
  /** Top-left of the image once shrunk to `scale`, in the small line (same reference) */
  smallX: number;
  smallY: number;
}

export interface ViralTitleWordsArt {
  words: ViralTitleWordArt[];
  /** Size of the small line's letters relative to the big title's */
  scale: number;
  /** Bottom of the small line's letters, from the title's top (to stack the notice under it) */
  smallTextBottom: number;
  /** Height of the big title's letters, first line's top to last line's bottom */
  bigTextHeight: number;
  /** The big title's size in title units (the League Gothic font size with capitals as tall) */
  unit: number;
}

interface TitleWord {
  text: string;
  gold: boolean;
}
type TitleLine = TitleWord[];
interface Box {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

const escFilterPath = (p: string) => p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");

/**
 * "white part|gold part" on one line; otherwise a line is white, or gold when it is the last one.
 * Words are written as the font wants them (all capitals, or capitals at the start of the main words).
 */
function parseTitleLines(rawLines: string[], titleCase: ViralFontDef['titleCase'] = 'upper'): TitleLine[] {
  const lines = rawLines.map((l) => String(l || '').trim()).filter(Boolean);
  let isFirstWord = true;
  let afterStop = false;
  const cased = (text: string) => {
    const out = titleCase === 'capitalized' ? applyViralTitleCase(text, titleCase, isFirstWord || afterStop) : text;
    isFirstWord = false;
    afterStop = /[:.?!]$/.test(text);
    return out;
  };
  return lines
    .map((line, i) => {
      const toWords = (s: string, gold: boolean) =>
        s
          .split(/\s+/)
          .filter(Boolean)
          .map((text) => ({ text: cased(text), gold }));
      if (line.includes('|')) {
        const [whitePart, goldPart] = line.split('|');
        return [...toWords(whitePart, false), ...toWords(goldPart || '', true)];
      }
      return toWords(line, i === lines.length - 1);
    })
    .filter((l) => l.length > 0);
}

const assTime = (sec: number) => {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `0:${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
};

/**
 * ASS that draws the title. With `oneWordPerSecond`, second k shows only word k (the others keep their
 * place but are invisible): rendering it at 1 frame per second gives one frame per word, each word exactly
 * where it sits in the full title.
 */
function buildTitleAss(opts: {
  canvasW: number;
  canvasH: number;
  lines: TitleLine[];
  fontSize: number;
  topY: number;
  shadow: boolean;
  oneWordPerSecond?: boolean;
  look?: ViralTitleDrawLook;
}): string {
  const { canvasW, canvasH, lines, fontSize, topY, shadow, oneWordPerSecond = false } = opts;
  const look = opts.look || CLASSIC_LOOK;
  // Every size of the look follows the height of the capitals, so any font gets the same proportions
  // (`u` is the League Gothic font size whose capitals are as tall as this font's)
  const u = viralTitleUnit(look.font, fontSize);
  // Lines sit tight, like a film poster
  const lineStep = u * VIRAL_TITLE_LOOK.lineStep * viralTitleLineStepFactor(look.font);
  // "A little bolder": an outline in the letter's own colour thickens every stroke
  const inkBord = Math.max(1, u * VIRAL_TITLE_LOOK.inkBord);
  const out = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${canvasW}`,
    `PlayResY: ${canvasH}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: T,${look.font.ass},${fontSize.toFixed(1)},&H00FFFFFF,&H00FFFFFF,&H00FFFFFF,&H00000000,${look.font.bold ? -1 : 0},0,0,0,100,100,${(u * VIRAL_TITLE_LOOK.spacing).toFixed(2)},0,1,0,0,8,0,0,0,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const cx = Math.round(canvasW / 2);
  const wordColor = (w: TitleWord) => (w.gold ? look.accentAss : look.mainAss);
  // What is drawn in one pass: the letters themselves, or (under them) each piece of shadow and edge
  type Pass = { dx: number; dy: number; tags: (w: TitleWord) => string };
  const passes: Pass[] = [];
  if (!shadow) {
    passes.push({
      dx: 0,
      dy: 0,
      tags: (w) => `\\alpha&H00&\\1c${wordColor(w)}\\3c${wordColor(w)}\\bord${inkBord.toFixed(2)}`,
    });
  } else {
    // The shadow's pieces and then the outline's: the same list the page's preview draws (src/utils/viralStyle.ts)
    const alphaHex = (opacity: number) =>
      Math.round((1 - Math.max(0, Math.min(1, opacity))) * 255)
        .toString(16)
        .toUpperCase()
        .padStart(2, '0');
    for (const piece of viralTitleUnderPasses(look.shadow, look.outline)) {
      const bord = Math.max(1, u * piece.bord);
      // A crisp edge still gets a hair of blur so it is not jagged; an offset copy stays sharp
      const blur = piece.blur > 0 ? Math.max(2, u * piece.blur) : piece.dx || piece.dy ? 0 : 0.6;
      const a = alphaHex(piece.opacity);
      passes.push({
        dx: u * piece.dx,
        dy: u * piece.dy,
        tags: (w) => {
          const ink = viralHexToAss(
            viralUnderInkHex(piece.ink, w.gold ? look.accentHex : look.mainHex, w.gold ? look.mainHex : look.accentHex)
          );
          return `\\alpha&H00&\\1c${ink}\\3c${ink}\\bord${bord.toFixed(2)}\\blur${blur.toFixed(1)}\\1a&H${a}&\\3a&H${a}&`;
        },
      });
    }
  }
  const shown = (pass: Pass) => (w: TitleWord) => `{${pass.tags(w)}}${w.text}`;
  const hidden = (w: TitleWord) => `{\\alpha&HFF&\\bord0\\blur0}${w.text}`;
  const lineEvent = (layer: number, pass: Pass, lineIdx: number, text: string, startSec: number, endSec: number) =>
    `Dialogue: ${layer},${assTime(startSec)},${assTime(endSec)},T,,0,0,0,,{\\an8\\pos(${Math.round(cx + pass.dx)},${Math.round(
      topY + lineIdx * lineStep + pass.dy
    )})}${text}`;
  if (!oneWordPerSecond) {
    passes.forEach((pass, layer) =>
      lines.forEach((line, i) => out.push(lineEvent(layer, pass, i, line.map(shown(pass)).join(' '), 0, 3600)))
    );
    return out.join('\n');
  }
  let k = 0;
  lines.forEach((line, i) => {
    line.forEach((_w, j) => {
      passes.forEach((pass, layer) => {
        const text = line.map((w, jj) => (jj === j ? shown(pass)(w) : hidden(w))).join(' ');
        out.push(lineEvent(layer, pass, i, text, k, k + 1));
      });
      k++;
    });
  });
  return out.join('\n');
}

/** Async and at low priority (12/13/2026: run in a row while a clip rendered, they held the server for seconds) */
async function runFfmpeg(ffmpegBin: string, args: string[]): Promise<{ ok: boolean; stderr: string }> {
  const r = await execFileText(ffmpegBin, ['-hide_banner', '-y', ...args], { timeout: 90000, maxBuffer: 32 * 1024 * 1024 });
  return { ok: r.ok, stderr: r.stderr };
}

/** Bounding box of what the ASS draws on a transparent canvas, one per frame (1 frame = 1 second). */
async function measureAssBoxes(
  ffmpegBin: string,
  fontsDir: string,
  assPath: string,
  canvasW: number,
  canvasH: number,
  frames: number
): Promise<Array<Box | null>> {
  const r = await runFfmpeg(ffmpegBin, [
    '-f',
    'lavfi',
    '-i',
    `color=c=black@0.0:s=${canvasW}x${canvasH}:r=1,format=rgba`,
    '-vf',
    `ass=filename='${escFilterPath(assPath)}':fontsdir='${escFilterPath(fontsDir)}':alpha=1,alphaextract,bbox=min_val=24`,
    '-frames:v',
    String(frames),
    '-f',
    'null',
    '-',
  ]);
  const boxes: Array<Box | null> = new Array(frames).fill(null);
  const re = /n:(\d+) pts:[^\n]*?x1:(\d+) x2:(\d+) y1:(\d+) y2:(\d+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(r.stderr)) !== null) {
    const n = Number(m[1]);
    if (n >= 0 && n < frames) boxes[n] = { x1: Number(m[2]), x2: Number(m[3]), y1: Number(m[4]), y2: Number(m[5]) };
  }
  return boxes;
}

/**
 * Filter graph that draws the text ASS over its shadow ASS with the look's texture, ending in [art].
 * The texture is multiplied into the letters' opacity (the shadow underneath stays whole, so the worn spots
 * read dark, as on a printed poster). "worn" is light pitting that is denser in some areas than others, a few
 * small chipped patches and the odd thin scratch; the other textures use the same pieces in other amounts.
 * The noise is a position hash, not random(): geq runs in slices and random() repeats in each one.
 */
function texturedTitleGraph(opts: {
  canvasW: number;
  canvasH: number;
  fontSize: number;
  fontsDir: string;
  textAss: string;
  shadowAss: string;
  look?: ViralTitleDrawLook;
}): string {
  const { canvasW, canvasH, fontsDir, textAss, shadowAss } = opts;
  const look = opts.look || CLASSIC_LOOK;
  const u = viralTitleUnit(look.font, opts.fontSize);
  const hash = (seed: number) => `mod(abs(sin(X*12.9898+Y*78.233+${seed})*43758.5453),1)`;
  const src = (expr: string, w: number, h: number) =>
    `nullsrc=s=${Math.max(2, Math.round(w))}x${Math.max(2, Math.round(h))}:r=1,format=gray,geq=lum='${expr}'`;
  const up = (flags: string) => `scale=${canvasW}:${canvasH}:flags=${flags},format=gray`;
  const g = Math.max(2, u / 85);
  const fontsArg = `fontsdir='${escFilterPath(fontsDir)}'`;
  // 0.5 is the classic amount; twice that is the most a texture may eat
  const a = look.texture === 'none' ? 0 : look.textureAmount;
  const n = (v: number, digits = 4) => String(Number(v.toFixed(digits)));

  // Each piece is a grey mask (white keeps the letter, black removes it); they are multiplied together
  const chains: string[] = [];
  const masks: string[] = [];
  const pits = (amount: number) => {
    chains.push(`${src(`255*${hash(11)}`, canvasW / g, canvasH / g)},${up('bilinear')}[nfine]`);
    chains.push(`${src(`255*${hash(23)}`, canvasW / (g * 34), canvasH / (g * 34))},${up('bicubic')}[nlow]`);
    chains.push(`[nfine][nlow]blend=all_expr='if(gt(A,${n(255 - 42 * amount, 2)}+B*0.16),0,255)',gblur=sigma=0.7[mpit]`);
    masks.push('mpit');
  };
  const chips = (amount: number, size: number, seed: number, label: string) => {
    chains.push(
      `${src(`255*${hash(seed)}`, canvasW / (g * size), canvasH / (g * size))},${up('bicubic')},lutyuv=y='if(gt(val,${n(255 - 18 * amount, 2)}),0,255)'[${label}]`
    );
    masks.push(label);
  };
  const scratches = (amount: number) => {
    chains.push(`${src(`if(gt(${hash(51)},${n(1 - 0.004 * amount, 5)}),0,255)`, canvasW / (g * 20), canvasH / (g * 0.7))},${up('bilinear')}[mscrh]`);
    chains.push(`${src(`if(gt(${hash(67)},${n(1 - 0.0016 * amount, 5)}),0,255)`, canvasW / (g * 0.7), canvasH / (g * 16))},${up('bilinear')}[mscrv]`);
    masks.push('mscrh', 'mscrv');
  };
  if (a > 0) {
    if (look.texture === 'worn') {
      pits(a);
      chips(a, 4.5, 37, 'mchip');
      scratches(a);
    } else if (look.texture === 'grain') {
      // Film grain: every letter is finely speckled, no holes
      chains.push(`${src(`255*(1-${n(Math.min(0.5, a * 0.45))}*${hash(83)})`, canvasW / (g * 0.8), canvasH / (g * 0.8))},${up('bilinear')}[mgrain]`);
      masks.push('mgrain');
      pits(a * 0.2);
    } else if (look.texture === 'scratched') {
      scratches(Math.min(3, a * 2.2));
      pits(a * 0.2);
    } else if (look.texture === 'stone') {
      // Carved stone: bigger chipped patches and coarse pitting, no scratches
      chips(Math.min(2.5, a * 1.5), 4.5, 37, 'mchip');
      chips(Math.min(2, a * 0.9), 10, 41, 'mchipbig');
      pits(a * 0.55);
    } else if (look.texture === 'ink') {
      // Uneven ink: whole areas print thin, as from a badly inked stamp
      chains.push(`${src(`255*${hash(11)}`, canvasW / g, canvasH / g)},${up('bilinear')}[nfine]`);
      chains.push(`${src(`255*${hash(29)}`, canvasW / (g * 16), canvasH / (g * 16))},${up('bicubic')}[nblot]`);
      chains.push(`[nfine][nblot]blend=all_expr='if(gt(A,255-${n(Math.min(140, a * 150), 1)}*max(0,B-105)/150),0,255)',gblur=sigma=0.8[mink]`);
      masks.push('mink');
    } else if (look.texture === 'halftone' || look.texture === 'lines' || look.texture === 'hatch') {
      // Regular patterns, with the sizes the page's preview uses (see viralPatternTexture)
      const pt = viralPatternTexture(look.texture, a);
      if (pt) {
        const P = Math.max(4, u * pt.period);
        const full = `nullsrc=s=${canvasW}x${canvasH}:r=1,format=gray`;
        if (look.texture === 'halftone') {
          const R = u * pt.radius;
          chains.push(`${full},geq=lum='255*clip(hypot(mod(X,${n(P, 2)})-${n(P / 2, 2)},mod(Y,${n(P, 2)})-${n(P / 2, 2)})-${n(R, 2)}+0.5,0,1)'[mpat]`);
        } else if (look.texture === 'lines') {
          const G = u * pt.gap;
          chains.push(`${full},geq=lum='255*clip(mod(Y,${n(P, 2)})-${n(G, 2)}+0.5,0,1)'[mpat]`);
        } else {
          const G = u * pt.gap;
          chains.push(`${full},geq=lum='255*clip((mod(X+Y,${n(P * Math.SQRT2, 2)})-${n(G * Math.SQRT2, 2)})/1.4142+0.5,0,1)'[mpat]`);
        }
        masks.push('mpat');
      }
    } else if (look.texture === 'cracked') {
      // Cracks: the contour lines of two smooth noises of different sizes
      const crack = (seed: number, size: number, label: string) => {
        chains.push(
          `${src(`255*${hash(seed)}`, canvasW / (g * size), canvasH / (g * size))},${up('bicubic')},lutyuv=y='if(lt(abs(val-128),${n(1.2 + 7 * a, 2)}),0,255)',gblur=sigma=0.6[${label}]`
        );
        masks.push(label);
      };
      crack(71, 22, 'mcrka');
      crack(73, 11, 'mcrkb');
    } else if (look.texture === 'dust') {
      // Sparse specks, a few of them larger
      chains.push(
        `${src(`if(gt(${hash(91)},${n(1 - (0.01 + 0.07 * a), 5)}),0,255)`, canvasW / (g * 2.4), canvasH / (g * 2.4))},${up('bilinear')},lutyuv=y='if(lt(val,150),0,255)',gblur=sigma=0.6[mdusta]`
      );
      chains.push(
        `${src(`if(gt(${hash(97)},${n(1 - (0.004 + 0.02 * a), 5)}),0,255)`, canvasW / (g * 5), canvasH / (g * 5))},${up('bicubic')},lutyuv=y='if(lt(val,150),0,255)',gblur=sigma=0.7[mdustb]`
      );
      masks.push('mdusta', 'mdustb');
    }
  }
  const out: string[] = [
    `color=c=black@0.0:s=${canvasW}x${canvasH}:r=1,format=rgba,ass=filename='${escFilterPath(textAss)}':${fontsArg}:alpha=1${masks.length ? ',split[t1][t2]' : '[txt]'}`,
  ];
  if (masks.length) {
    out.push(`[t1]alphaextract,format=gray[ta]`);
    out.push(...chains);
    // Multiplied in pairs (pits with chips, one scratch with the other, then both), as the classic look does
    let level = masks.slice();
    let tmpIdx = 0;
    while (level.length > 1) {
      const next: string[] = [];
      for (let i = 0; i < level.length; i += 2) {
        if (i + 1 >= level.length) {
          next.push(level[i]);
          continue;
        }
        const label = level.length === 2 ? 'mask' : `m${++tmpIdx}`;
        out.push(`[${level[i]}][${level[i + 1]}]blend=all_mode=multiply[${label}]`);
        next.push(label);
      }
      level = next;
    }
    out.push(`[ta][${level[0]}]blend=all_mode=multiply[ta2]`);
    out.push(`[t2][ta2]alphamerge[txt]`);
  }
  out.push(`color=c=black@0.0:s=${canvasW}x${canvasH}:r=1,format=rgba,ass=filename='${escFilterPath(shadowAss)}':${fontsArg}:alpha=1[sh]`);
  out.push(`[sh][txt]overlay=format=auto[art]`);
  return out.join(';');
}

/** Temp-file helper: everything it makes is removed by `cleanup()`. */
function tempFiles() {
  const stamp = `${Date.now()}_${Math.round(Math.random() * 1e6)}`;
  const made: string[] = [];
  return {
    path: (name: string) => {
      const p = path.join(os.tmpdir(), `viral_title_${stamp}_${name}`);
      made.push(p);
      return p;
    },
    write: (name: string, content: string) => {
      const p = path.join(os.tmpdir(), `viral_title_${stamp}_${name}`);
      fs.writeFileSync(p, content, 'utf8');
      made.push(p);
      return p;
    },
    cleanup: () => {
      for (const p of made) {
        try {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {}
      }
    },
  };
}

/** Font size at which the widest line fills `maxTextWidthPx`, never above `maxFontSize`. */
async function fitFontSize(
  ffmpegBin: string,
  fontsDir: string,
  tmp: ReturnType<typeof tempFiles>,
  name: string,
  lines: TitleLine[],
  maxTextWidthPx: number,
  maxFontSize: number,
  look?: ViralTitleDrawLook
): Promise<number | null> {
  const refSize = 200;
  // Wide fonts need a wider sheet to be measured on
  const refW = look && look.font.widthFactor > 1.4 ? 16000 : 8000;
  const refH = Math.round(200 + lines.length * refSize * 1.2);
  const refAss = tmp.write(`${name}_ref.ass`, buildTitleAss({ canvasW: refW, canvasH: refH, lines, fontSize: refSize, topY: 60, shadow: false, look }));
  const box = (await measureAssBoxes(ffmpegBin, fontsDir, refAss, refW, refH, 1))[0];
  if (!box) return null;
  const refTextW = Math.max(1, box.x2 - box.x1 + 1);
  return Math.max(18, Math.min(maxFontSize, (refSize * maxTextWidthPx) / refTextW));
}

/** How far the look's shadow and outline reach beyond the letters, in title units */
const reachOf = (look: ViralTitleDrawLook) => viralTitleUnderReach(look.shadow, look.outline);
/** `unit`: the font size in title units (the League Gothic size with capitals as tall), see viralTitleUnit */
const padFor = (unit: number, look: ViralTitleDrawLook) => Math.round(Math.max(28, unit * Math.max(0.36, reachOf(look) + 0.06)));
/** Extra width on each side of the frame so a wide shadow is not cut where the text comes near the edge */
const sideRoomFor = (unit: number, frameW: number, look: ViralTitleDrawLook) =>
  2 * Math.ceil(Math.max(0, unit * (reachOf(look) + 0.04) - frameW * 0.07) / 2);
/** Tall enough for the lines at their distance plus the last line's full height in the font's own size. */
const canvasHeightFor = (lineCount: number, fontSize: number, look: ViralTitleDrawLook) => {
  const unit = viralTitleUnit(look.font, fontSize);
  const linesH = Math.max(
    lineCount * unit * 1.05,
    (lineCount - 1) * unit * VIRAL_TITLE_LOOK.lineStep * viralTitleLineStepFactor(look.font) + fontSize * 1.05
  );
  return 2 * Math.round((padFor(unit, look) * 2 + linesH + 40) / 2);
};
/** The font file is where the render looks for it (a font with no file is one the system has). */
const fontAvailable = (fontsDir: string, look: ViralTitleDrawLook) =>
  !look.font.file || fs.existsSync(path.join(fontsDir, look.font.file));

/**
 * Draws the lines as one transparent PNG, `frameW` wide (so it is laid at x = 0) and cropped to the text's
 * height. The font grows until the widest line fills `maxTextWidthPx`, up to `maxFontSize`.
 * Returns null when it cannot be drawn (missing font, ffmpeg error): the caller then leaves it out rather
 * than failing the whole clip.
 */
export async function renderViralTitleArt(opts: {
  ffmpegBin: string;
  fontsDir: string;
  lines: string[];
  frameW: number;
  maxTextWidthPx: number;
  /** Largest size, as the ASS font size League Gothic would have (other fonts get capitals just as tall) */
  maxFontSize: number;
  outPath: string;
  /** The documentary's design; absent, the classic look */
  look?: ViralTitleDrawLook;
}): Promise<ViralTitleArt | null> {
  const { ffmpegBin, fontsDir, frameW, maxTextWidthPx, outPath } = opts;
  const look = opts.look || CLASSIC_LOOK;
  const lines = parseTitleLines(opts.lines, look.font.titleCase);
  if (lines.length === 0) return null;
  if (!fontAvailable(fontsDir, look)) return null;
  const maxFontSize = viralMaxFontSizeFor(look.font, opts.maxFontSize);
  const tmp = tempFiles();
  try {
    const fontSize = await fitFontSize(ffmpegBin, fontsDir, tmp, 'art', lines, maxTextWidthPx, maxFontSize, look);
    if (!fontSize) return null;
    const artUnit = viralTitleUnit(look.font, fontSize);
    const pad = padFor(artUnit, look);
    const sideRoom = sideRoomFor(artUnit, frameW, look);
    const canvasW = 2 * Math.round(frameW / 2) + 2 * sideRoom;
    const canvasH = canvasHeightFor(lines.length, fontSize, look);
    const assArgs = { canvasW, canvasH, lines, fontSize, topY: pad, look };
    const textAss = tmp.write('art_text.ass', buildTitleAss({ ...assArgs, shadow: false }));
    const shadowAss = tmp.write('art_shadow.ass', buildTitleAss({ ...assArgs, shadow: true }));
    const box = (await measureAssBoxes(ffmpegBin, fontsDir, textAss, canvasW, canvasH, 1))[0];
    if (!box) return null;
    const cropY = Math.max(0, box.y1 - pad);
    const cropH = 2 * Math.round(Math.min(canvasH - cropY, box.y2 - box.y1 + 1 + pad * 2) / 2);
    const graph = `${texturedTitleGraph({ canvasW, canvasH, fontSize, fontsDir, textAss, shadowAss, look })};[art]crop=${canvasW}:${cropH}:0:${cropY}[out]`;
    const r = await runFfmpeg(ffmpegBin, ['-filter_complex', graph, '-map', '[out]', '-frames:v', '1', outPath]);
    if (!r.ok || !fs.existsSync(outPath)) {
      console.warn('[ViralClips] No se pudo dibujar el texto:', r.stderr.slice(-400));
      return null;
    }
    return { path: outPath, x: -sideRoom, width: canvasW, height: cropH, padTop: box.y1 - cropY };
  } catch (e) {
    console.warn('[ViralClips] No se pudo dibujar el texto:', e);
    return null;
  } finally {
    tmp.cleanup();
  }
}

/**
 * Draws the title one image per word, each with its place in the big opening title and in the small line
 * that stays on screen, so the render can move and shrink every word on its own between the two.
 * `bigLines` and `smallLines` hold the same words in the same order, only broken into lines differently.
 * Returns null when it cannot be drawn; `outPrefix` + "_NN.png" are the files it leaves (the caller deletes them).
 */
export async function renderViralTitleWords(opts: {
  ffmpegBin: string;
  fontsDir: string;
  bigLines: string[];
  smallLines: string[];
  frameW: number;
  bigMaxTextWidthPx: number;
  bigMaxFontSize: number;
  smallMaxTextWidthPx: number;
  smallMaxFontSize: number;
  outPrefix: string;
  /** The documentary's design; absent, the classic look. Font sizes are given as League Gothic's. */
  look?: ViralTitleDrawLook;
}): Promise<ViralTitleWordsArt | null> {
  const { ffmpegBin, fontsDir, frameW, outPrefix } = opts;
  const look = opts.look || CLASSIC_LOOK;
  const bigLines = parseTitleLines(opts.bigLines, look.font.titleCase);
  const smallLines = parseTitleLines(opts.smallLines, look.font.titleCase);
  const wordCount = bigLines.reduce((acc, l) => acc + l.length, 0);
  if (wordCount === 0 || wordCount > 40) return null;
  if (smallLines.reduce((acc, l) => acc + l.length, 0) !== wordCount) return null;
  if (!fontAvailable(fontsDir, look)) return null;
  const tmp = tempFiles();
  try {
    const bigFont = await fitFontSize(ffmpegBin, fontsDir, tmp, 'big', bigLines, opts.bigMaxTextWidthPx, viralMaxFontSizeFor(look.font, opts.bigMaxFontSize), look);
    const smallFontFit = await fitFontSize(
      ffmpegBin,
      fontsDir,
      tmp,
      'small',
      smallLines,
      opts.smallMaxTextWidthPx,
      viralMaxFontSizeFor(look.font, opts.smallMaxFontSize),
      look
    );
    if (!bigFont || !smallFontFit) return null;
    // The small line is never bigger than the opening title
    const smallFont = Math.min(smallFontFit, bigFont);
    const scale = smallFont / bigFont;
    // Where each word sits: one frame per word, in the big title and in the small line
    const bigUnit = viralTitleUnit(look.font, bigFont);
    // Wider than the frame when the shadow is: positions are taken back to the frame at the end
    const sideRoom = sideRoomFor(bigUnit, frameW, look);
    const canvasW = 2 * Math.round(frameW / 2) + 2 * sideRoom;
    const bigPad = padFor(bigUnit, look);
    const bigH = canvasHeightFor(bigLines.length, bigFont, look);
    const bigArgs = { canvasW, canvasH: bigH, lines: bigLines, fontSize: bigFont, topY: bigPad, oneWordPerSecond: true, look };
    const bigTextAss = tmp.write('big_text.ass', buildTitleAss({ ...bigArgs, shadow: false }));
    const bigShadowAss = tmp.write('big_shadow.ass', buildTitleAss({ ...bigArgs, shadow: true }));
    const bigBoxes = await measureAssBoxes(ffmpegBin, fontsDir, bigTextAss, canvasW, bigH, wordCount);
    const smallPad = padFor(viralTitleUnit(look.font, smallFont), look);
    const smallH = canvasHeightFor(smallLines.length, smallFont, look);
    const smallTextAss = tmp.write(
      'small_text.ass',
      buildTitleAss({ canvasW, canvasH: smallH, lines: smallLines, fontSize: smallFont, topY: smallPad, shadow: false, oneWordPerSecond: true, look })
    );
    const smallBoxes = await measureAssBoxes(ffmpegBin, fontsDir, smallTextAss, canvasW, smallH, wordCount);
    if (bigBoxes.some((b) => !b) || smallBoxes.some((b) => !b)) return null;

    // Every word drawn with its shadow and texture, each on its own full-size frame
    const seqPattern = path.join(os.tmpdir(), `viral_title_seq_${Date.now()}_${Math.round(Math.random() * 1e6)}_%02d.png`);
    const seqFile = (k: number) => seqPattern.replace('%02d', String(k).padStart(2, '0'));
    const seqRun = await runFfmpeg(ffmpegBin, [
      '-filter_complex',
      texturedTitleGraph({ canvasW, canvasH: bigH, fontSize: bigFont, fontsDir, textAss: bigTextAss, shadowAss: bigShadowAss, look }),
      '-map',
      '[art]',
      '-frames:v',
      String(wordCount),
      '-start_number',
      '0',
      seqPattern,
    ]);
    const seqFiles = Array.from({ length: wordCount }, (_v, k) => seqFile(k));
    try {
      if (!seqRun.ok || seqFiles.some((f) => !fs.existsSync(f))) {
        console.warn('[ViralClips] No se pudieron dibujar las palabras del título:', seqRun.stderr.slice(-400));
        return null;
      }
      // Cut each word out of its frame, with room for its shadow
      const margin = Math.round(bigUnit * Math.max(0.3, reachOf(look) + 0.04));
      const crops = (bigBoxes as Box[]).map((b) => {
        const x = Math.max(0, b.x1 - margin);
        const y = Math.max(0, b.y1 - margin);
        const w = 2 * Math.ceil((Math.min(canvasW, b.x2 + 1 + margin) - x) / 2);
        const h = 2 * Math.ceil((Math.min(bigH, b.y2 + 1 + margin) - y) / 2);
        return { x, y, w: Math.min(w, canvasW - x), h: Math.min(h, bigH - y) };
      });
      const cropArgs: string[] = [];
      seqFiles.forEach((f) => cropArgs.push('-i', f));
      cropArgs.push('-filter_complex', crops.map((c, k) => `[${k}:v]crop=${c.w}:${c.h}:${c.x}:${c.y}[o${k}]`).join(';'));
      const outFiles = crops.map((_c, k) => `${outPrefix}_${String(k).padStart(2, '0')}.png`);
      outFiles.forEach((f, k) => cropArgs.push('-map', `[o${k}]`, '-frames:v', '1', f));
      const cropRun = await runFfmpeg(ffmpegBin, cropArgs);
      if (!cropRun.ok || outFiles.some((f) => !fs.existsSync(f))) {
        console.warn('[ViralClips] No se pudieron recortar las palabras del título:', cropRun.stderr.slice(-400));
        for (const f of outFiles) {
          try {
            if (fs.existsSync(f)) fs.unlinkSync(f);
          } catch {}
        }
        return null;
      }
      // Heights are measured from the top of the letters (the title's top is where its first letters start)
      const bigInkTop = Math.min(...(bigBoxes as Box[]).map((b) => b.y1));
      const smallInkTop = Math.min(...(smallBoxes as Box[]).map((b) => b.y1));
      const words: ViralTitleWordArt[] = crops.map((c, k) => {
        const big = (bigBoxes as Box[])[k];
        const small = (smallBoxes as Box[])[k];
        return {
          path: outFiles[k],
          width: c.w,
          height: c.h,
          bigX: c.x - sideRoom,
          bigY: c.y - bigInkTop,
          // The word's ink starts (big.x1 - c.x) pixels into the image; shrunk, that offset shrinks too
          smallX: small.x1 - sideRoom - (big.x1 - c.x) * scale,
          smallY: small.y1 - smallInkTop - (big.y1 - c.y) * scale,
        };
      });
      const smallTextBottom = Math.max(...(smallBoxes as Box[]).map((b) => b.y2)) - smallInkTop;
      const bigTextHeight = Math.max(...(bigBoxes as Box[]).map((b) => b.y2)) - bigInkTop;
      return { words, scale, smallTextBottom, bigTextHeight, unit: bigUnit };
    } finally {
      for (const f of seqFiles) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {}
      }
    }
  } catch (e) {
    console.warn('[ViralClips] No se pudieron dibujar las palabras del título:', e);
    return null;
  } finally {
    tmp.cleanup();
  }
}

/**
 * ffmpeg inputs and filter chain that lay the title's words over `inLabel`: each word comes in (the design's
 * animation; the classic one is a short fade of the whole title), sits in the big title, then (with `morph`)
 * becomes part of the small line that stays until the end of the clip, the way the design's transition says:
 * gliding and shrinking to its place, or leaving while a small copy of it arrives there.
 * Every curve here is the one the page's preview draws (viralTitleEntranceState / viralTitleShrinkState).
 */
export function buildViralTitleWordFilters(opts: {
  art: ViralTitleWordsArt;
  firstInputIdx: number;
  inLabel: string;
  /** Frame y where the small line's letters start (the title's usual place under the logo) */
  titleTopY: number;
  /** Frame y where the big title's letters start; lower than `titleTopY` when it has to clear a face */
  bigTopY?: number;
  totalDurSec: number;
  morph: { startSec: number; durSec: number; staggerSec: number } | null;
  /** How the words come in (the design's); absent, the classic fade */
  anim?: ViralTitleAnim;
  /** How the big title becomes the small line (the design's); absent, each word glides to its place */
  shrink?: ViralTitleShrink;
  /** Frame width, for the animations that move the words */
  frameW?: number;
  /** The words start coming in this many seconds into the video (a trailer's end card); absent, at its start */
  startAtSec?: number;
  /** The words leave at this second (a trailer's cover frame has its own title); absent, they stay to the end */
  untilSec?: number;
}): { inputArgs: string[]; inputCount: number; chain: string; outLabel: string } {
  const { art, firstInputIdx, titleTopY, totalDurSec, morph } = opts;
  const anim: ViralTitleAnim = opts.anim || 'fade';
  const spec = viralTitleShrinkSpec(opts.shrink);
  const frameW = opts.frameW || 1440;
  const inputArgs: string[] = [];
  let inputCursor = firstInputIdx;
  let inputCount = 0;
  let chain = '';
  let last = opts.inLabel;
  const f = (n: number) => n.toFixed(3);
  const addWordInput = (file: string, durSec: number): string => {
    const idx = inputCursor++;
    inputCount++;
    inputArgs.push('-loop', '1', '-framerate', '30', '-t', f(Math.max(0.1, durSec)), '-i', file);
    return `${idx}:v`;
  };
  const count = art.words.length;
  // A transparent strip beside the word and a window that slides over both: the word is shown (or hidden)
  // from its left edge as `progress` goes 0 → 1
  const wipeIn = (w: number, h: number, progress: string) =>
    `,pad=w=${w * 2}:h=${h}:x=${w}:y=0:color=black@0.0,crop=w=${w}:h=${h}:x='${w}*${progress}':y=0:exact=1`;
  const wipeOut = (w: number, h: number, progress: string) =>
    `,pad=w=${w * 2}:h=${h}:x=0:y=0:color=black@0.0,crop=w=${w}:h=${h}:x='${w}*${progress}':y=0:exact=1`;
  art.words.forEach((w, k) => {
    const x0 = w.bigX;
    const y0 = (opts.bigTopY ?? titleTopY) + w.bigY;
    const entrance = viralTitleEntrance(anim, k, count);
    const inAt = entrance.startSec + (Number(opts.startAtSec) || 0);
    const inDur = entrance.durSec;
    // 0 → 1 while the word comes in
    const pin = `clip((t-${f(inAt)})/${f(inDur)},0,1)`;
    const out3 = `pow(1-${pin},3)`;
    let pre = `format=rgba`;
    // Size on top of the word's own, as expressions (width and height), and what is added to its place
    const mulX: string[] = [];
    const mulY: string[] = [];
    let xAdd = '';
    let yAdd = '';
    let wantsBlurCopy = false;
    const fadeIn = (sec: number) => {
      pre += `,fade=t=in:st=${f(inAt)}:d=${f(sec)}:alpha=1`;
    };
    if (anim === 'slide') {
      fadeIn(0.2);
      xAdd += `-${f(frameW * VIRAL_TITLE_SLIDE_FRAC)}*${out3}`;
    } else if (anim === 'slide_right') {
      fadeIn(0.2);
      xAdd += `+${f(frameW * VIRAL_TITLE_SLIDE_FRAC)}*${out3}`;
    } else if (anim === 'rise') {
      fadeIn(0.2);
      yAdd += `+${f(frameW * VIRAL_TITLE_RISE_FRAC)}*${out3}`;
    } else if (anim === 'fall') {
      fadeIn(0.2);
      yAdd += `-${f(frameW * VIRAL_TITLE_RISE_FRAC)}*${out3}`;
    } else if (anim === 'zoom') {
      fadeIn(0.1);
      // Starts bigger and lands on its place, growing from its centre
      const m = `(1+${f(VIRAL_TITLE_ZOOM_FROM - 1)}*(1-${pin}*${pin}))`;
      mulX.push(m);
      mulY.push(m);
    } else if (anim === 'grow') {
      fadeIn(0.12);
      const m = `(1+${f(VIRAL_TITLE_GROW_FROM - 1)}*${out3})`;
      mulX.push(m);
      mulY.push(m);
    } else if (anim === 'bounce') {
      fadeIn(0.1);
      const B = VIRAL_TITLE_BOUNCE;
      const m = `if(lt(${pin},${f(B.upTo)}),${f(B.from)}+${f(B.peak - B.from)}*${pin}/${f(B.upTo)},${f(B.peak)}+${f(1 - B.peak)}*(${pin}-${f(B.upTo)})/${f(1 - B.upTo)})`;
      mulX.push(`(${m})`);
      mulY.push(`(${m})`);
    } else if (anim === 'unfold') {
      fadeIn(0.06);
      mulY.push(`(${f(VIRAL_TITLE_UNFOLD_FROM)}+${f(1 - VIRAL_TITLE_UNFOLD_FROM)}*(1-${out3}))`);
    } else if (anim === 'wipe') {
      fadeIn(0.03);
      pre += wipeIn(w.width, w.height, pin);
      xAdd += `-${f(w.width)}*(1-${pin})`;
    } else if (anim === 'blur') {
      // A blurred copy comes first and gives way to the sharp word
      wantsBlurCopy = true;
      pre += `,fade=t=in:st=${f(inAt + inDur * 0.3)}:d=${f(inDur * 0.7)}:alpha=1`;
    } else {
      // fade (the whole title), words and typewriter (one after another, soft or sharp)
      fadeIn(inDur);
    }

    // The change from big to small
    const swap = morph && spec.kind === 'swap';
    const t0 = morph ? morph.startSec + k * morph.staggerSec : 0;
    let glideScale = '';
    let xExpr = f(x0);
    let yExpr = f(y0);
    let trimMain = '';
    let mainDurSec = opts.untilSec !== undefined ? opts.untilSec + 0.05 : totalDurSec + 0.5;
    let smallChain = '';
    let smallDurSec = 0;
    let smallOverlay: { x: string; y: string } | null = null;
    if (morph && !swap) {
      const p = `clip((t-${f(t0)})/${f(morph.durSec)},0,1)`;
      // Smoothstep (starts and lands gently), a curve that overshoots and settles, or a fast landing
      const e =
        spec.ease === 'back'
          ? `(1+2.70158*pow(${p}-1,3)+1.70158*pow(${p}-1,2))`
          : spec.ease === 'out'
          ? `(1-pow(1-${p},3))`
          : `(${p}*${p}*(3-2*${p}))`;
      const ey = spec.arc ? `(${e}*${e})` : e;
      glideScale = `(1+(${f(art.scale)}-1)*${e})`;
      xExpr = `${f(x0)}+(${f(w.smallX)}-${f(x0)})*${e}`;
      yExpr = `${f(y0)}+(${f(titleTopY + w.smallY)}-${f(y0)})*${ey}`;
    } else if (morph && swap) {
      const S = VIRAL_SHRINK_SWAP;
      const M = VIRAL_SHRINK_MOVE;
      const outDur = morph.durSec * S.outShare;
      const inStart = t0 + morph.durSec * S.inAt;
      const inDur2 = morph.durSec * (1 - S.inAt);
      const po = `clip((t-${f(t0)})/${f(outDur)},0,1)`;
      const pi = `clip((t-${f(inStart)})/${f(inDur2)},0,1)`;
      const fadeOut = `,fade=t=out:st=${f(t0)}:d=${f(outDur)}:alpha=1`;
      // The big word leaves...
      if (spec.swap === 'fade') pre += fadeOut;
      else if (spec.swap === 'zoom') {
        pre += fadeOut;
        const m = `(1+${f(M.zoomOutTo - 1)}*${po})`;
        mulX.push(m);
        mulY.push(m);
      } else if (spec.swap === 'slide') {
        pre += fadeOut;
        xAdd += `-${f(frameW * M.slideFrac)}*${po}*${po}`;
      } else if (spec.swap === 'drop') {
        pre += fadeOut;
        yAdd += `+${f(frameW * M.dropFrac)}*${po}*${po}`;
      } else if (spec.swap === 'wipe') {
        pre += wipeOut(w.width, w.height, po);
        xAdd += `+${f(w.width)}*${po}`;
      }
      trimMain = `,trim=duration=${f(t0 + outDur)}`;
      mainDurSec = t0 + outDur + 0.05;
      // ...and the same word, already small, arrives at its place in the line that stays
      const sw = Math.max(2, Math.round(w.width * art.scale));
      const sh = Math.max(2, Math.round(w.height * art.scale));
      let sPre = `format=rgba,scale=${sw}:${sh}:flags=bicubic,setpts=PTS+${f(inStart)}/TB`;
      let sx = f(w.smallX);
      let sy = f(titleTopY + w.smallY);
      const sFade = (sec: number) => `,fade=t=in:st=${f(inStart)}:d=${f(Math.max(0.02, sec))}:alpha=1`;
      const sOut3 = `pow(1-${pi},3)`;
      if (spec.swap === 'fade') sPre += sFade(inDur2);
      else if (spec.swap === 'zoom') {
        sPre += sFade(inDur2 * 0.4);
        const m = `(1+${f(M.zoomInFrom - 1)}*(1-${pi}*${pi}))`;
        sPre += `,scale=w='max(2,${sw}*${m})':h='max(2,${sh}*${m})':eval=frame:flags=bilinear`;
        sx += `-${f(sw / 2)}*(${m}-1)`;
        sy += `-${f(sh / 2)}*(${m}-1)`;
      } else if (spec.swap === 'slide') {
        sPre += sFade(inDur2 * 0.4);
        sx += `+${f(frameW * M.slideFrac)}*${sOut3}`;
      } else if (spec.swap === 'drop') {
        sPre += sFade(inDur2 * 0.4);
        sy += `-${f(frameW * M.dropFrac)}*${sOut3}`;
      } else if (spec.swap === 'wipe') {
        sPre += wipeIn(sw, sh, pi);
        sx += `-${f(sw)}*(1-${pi})`;
      }
      smallChain = sPre;
      const smallEndAt = opts.untilSec !== undefined ? Math.min(totalDurSec + 0.5, opts.untilSec + 0.05) : totalDurSec + 0.5;
      smallDurSec = Math.max(0.1, smallEndAt - inStart);
      smallOverlay = { x: sx, y: sy };
    }

    // Size: the entrance's and the leaving's own, times the glide's; the word grows and shrinks from its centre
    const mx = [glideScale, ...mulX].filter(Boolean);
    const my = [glideScale, ...mulX.length || mulY.length ? mulY : []].filter(Boolean);
    const extraX = mulX.length ? `(${mulX.join('*')})` : '';
    const extraY = mulY.length ? `(${mulY.join('*')})` : '';
    let scaleFilter = '';
    if (mx.length || my.length) {
      const wExpr = `max(2,${w.width}${mx.map((m) => `*${m}`).join('')})`;
      const hExpr = `max(2,${w.height}${my.map((m) => `*${m}`).join('')})`;
      scaleFilter = `,scale=w='${wExpr}':h='${hExpr}':eval=frame:flags=bilinear`;
    }
    if (extraX) xAdd += `-${f(w.width / 2)}*(${extraX}-1)`;
    if (extraY) yAdd += `-${f(w.height / 2)}*(${extraY}-1)`;
    xExpr += xAdd;
    yExpr += yAdd;

    // Separate bounded `-loop 1 -t <phaseDur>` inputs instead of `split=2`/`split=3`:
    // libavfilter's `split` buffers uncompressed RGBA clones for the whole clip when one branch trims early (9 GB leak).
    if (wantsBlurCopy) {
      const rawBlurEnd = inAt + inDur + 0.1;
      const blurEndSec = opts.untilSec !== undefined ? Math.min(rawBlurEnd, opts.untilSec) : rawBlurEnd;
      if (blurEndSec > 0.001) {
        const blurSrc = addWordInput(w.path, blurEndSec + 0.05);
        const sigma = Math.max(2, art.unit * VIRAL_TITLE_BLUR_UNITS);
        const fadeOutAt = inAt + inDur * 0.45;
        chain += `;[${blurSrc}]format=rgba,trim=duration=${f(blurEndSec)},gblur=sigma=${f(sigma)},fade=t=in:st=${f(inAt)}:d=0.2:alpha=1,fade=t=out:st=${f(fadeOutAt)}:d=${f(inDur * 0.55)}:alpha=1[twblur${k}]`;
        chain += `;[${last}][twblur${k}]overlay=x='${f(x0)}':y='${f(y0)}':eof_action=pass:format=auto[vtwb${k}]`;
        last = `vtwb${k}`;
      }
    }
    const cappedMainEnd =
      trimMain && opts.untilSec !== undefined
        ? Math.min(mainDurSec - 0.05, opts.untilSec)
        : trimMain
          ? mainDurSec - 0.05
          : opts.untilSec;
    if (cappedMainEnd === undefined || cappedMainEnd > 0.001) {
      const effectiveMainInputDur = cappedMainEnd !== undefined ? Math.max(0.1, cappedMainEnd + 0.05) : mainDurSec;
      const effectiveMainTrim = cappedMainEnd !== undefined ? `,trim=duration=${f(cappedMainEnd)}` : '';
      const mainSrc = addWordInput(w.path, effectiveMainInputDur);
      chain += `;[${mainSrc}]${pre}${effectiveMainTrim}${scaleFilter}[tword${k}];[${last}][tword${k}]overlay=x='${xExpr}':y='${yExpr}':eof_action=pass:format=auto[vtw${k}]`;
      last = `vtw${k}`;
    }
    if (smallChain && smallOverlay && (opts.untilSec === undefined || opts.untilSec > 0.001)) {
      const smallSrc = addWordInput(w.path, smallDurSec);
      const smallUntilTrim = opts.untilSec !== undefined ? `,trim=end=${f(opts.untilSec)}` : '';
      chain += `;[${smallSrc}]${smallChain}${smallUntilTrim}[tsmall${k}];[${last}][tsmall${k}]overlay=x='${smallOverlay.x}':y='${smallOverlay.y}':eof_action=pass:format=auto[vts${k}]`;
      last = `vts${k}`;
    }
  });
  return { inputArgs, inputCount, chain, outLabel: last };
}
