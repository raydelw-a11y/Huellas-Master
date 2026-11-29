import React, { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { VIRAL_TITLE_LOOK, type ViralTitleSpan } from '../utils/viralTitle';
import {
  VIRAL_REF_CAP_ASS,
  VIRAL_TITLE_WORD_REST,
  viralFontById,
  viralTitleEntrance,
  viralTitleEntranceState,
  viralTitleShrinkState,
  viralTitleWordLines,
  type ViralDocStyle,
  type ViralTitleWordState,
} from '../utils/viralStyle';
import { useViralFontTick, viralFontMetrics } from '../utils/viralFonts';
import { ViralStyledTitle, applyViralTitleWordState, viralStyledTitleLayout } from './ViralStyledTitle';

// The Viral Clips title in the page's preview, through the whole clip, the way the exported clip shows it
// (server/viralTitleArt.ts): its words come in with the design's entrance, sit in the big title, and then
// become the small line that stays — each word gliding and shrinking to its place, or leaving while a small
// copy of it arrives — with the design's transition. Both titles are drawn all the time; this moves their words.

export interface ViralTitleStageProps {
  bigLines: string[];
  smallLines: string[];
  frameW: number;
  frameH: number;
  /** Where the capitals of the big title and of the small line start, in CSS pixels from the frame's top */
  bigTopPx: number;
  smallTopPx: number;
  docStyle: ViralDocStyle;
  /** When each piece is on screen (see computeViralTitleTimeline) */
  timeline: {
    big: ViralTitleSpan | null;
    small: ViralTitleSpan | null;
    morph: { startSec: number; durSec: number; staggerSec: number } | null;
  };
  /** The clip's current second (used while paused) and how to read it every frame while it plays */
  clipSec: number;
  playing: boolean;
  getClipSec: () => number;
}

const combine = (a: ViralTitleWordState, b: ViralTitleWordState): ViralTitleWordState => ({
  opacity: a.opacity * b.opacity,
  shiftFrac: a.shiftFrac + b.shiftFrac,
  shiftYFrac: a.shiftYFrac + b.shiftYFrac,
  scale: a.scale * b.scale,
  scaleY: a.scaleY * b.scaleY,
  reveal: b.reveal < 1 ? b.reveal : a.reveal,
  revealFrom: b.reveal < 1 ? b.revealFrom : a.revealFrom,
  blurUnits: Math.max(a.blurUnits, b.blurUnits),
});

export const ViralTitleStage: React.FC<ViralTitleStageProps> = ({
  bigLines,
  smallLines,
  frameW,
  frameH,
  bigTopPx,
  smallTopPx,
  docStyle,
  timeline,
  clipSec,
  playing,
  getClipSec,
}) => {
  const L = VIRAL_TITLE_LOOK;
  const font = viralFontById(docStyle.titleFont);
  const fontTick = useViralFontTick(font);
  const bigEls = useRef<Array<HTMLSpanElement | null>>([]);
  const smallEls = useRef<Array<HTMLSpanElement | null>>([]);
  const wordCount = useMemo(
    () => viralTitleWordLines(bigLines, font.titleCase).reduce((acc, l) => acc + l.length, 0),
    [bigLines.join('\n'), font.titleCase]
  );
  // As in the render: the line that stays is never bigger than the opening title
  const bigFontPx = useMemo(
    () =>
      viralStyledTitleLayout(font, viralTitleWordLines(bigLines, font.titleCase), frameW, frameH, L.bigTextWFrac, L.bigFontHFrac)
        .fontPx,
    [bigLines.join('\n'), font.id, frameW, frameH, fontTick]
  );
  const anim = docStyle.titleAnimation;
  const shrink = docStyle.titleShrink;
  const morph = timeline.small ? timeline.morph : null;
  // A clip too short for the small line: the big title simply goes when its time is over
  const bigGoneAt = !morph && timeline.big ? timeline.big.endSec : Infinity;
  const entranceEnd = useMemo(() => {
    let end = 0;
    for (let k = 0; k < wordCount; k++) {
      const e = viralTitleEntrance(anim, k, wordCount);
      end = Math.max(end, e.startSec + e.durSec);
    }
    return end;
  }, [anim, wordCount]);

  // Where each big word has to travel to become its small copy: measured on the page, with nothing moved
  const travelRef = useRef<{ key: string; list: Array<{ dx: number; dy: number; scale: number } | null>; unit: number; smallUnit: number }>({
    key: '',
    list: [],
    unit: 0,
    smallUnit: 0,
  });
  const layoutKey = [
    bigLines.join('|'),
    smallLines.join('|'),
    frameW.toFixed(1),
    frameH.toFixed(1),
    bigTopPx.toFixed(1),
    smallTopPx.toFixed(1),
    docStyle.titleFont,
    fontTick,
    wordCount,
  ].join('~');
  const measure = () => {
    const list: Array<{ dx: number; dy: number; scale: number } | null> = [];
    let unit = 0;
    let smallUnit = 0;
    const capEm = viralFontMetrics(font).capEm;
    for (let k = 0; k < wordCount; k++) {
      const b = bigEls.current[k];
      const s = smallEls.current[k];
      if (b) b.style.transform = '';
      if (s) s.style.transform = '';
    }
    for (let k = 0; k < wordCount; k++) {
      const b = bigEls.current[k];
      const s = smallEls.current[k];
      if (!b || !s) {
        list.push(null);
        continue;
      }
      const rb = b.getBoundingClientRect();
      const rs = s.getBoundingClientRect();
      if (!(rb.height > 0) || !(rs.height > 0)) {
        list.push(null);
        continue;
      }
      // Each word's box is one font size tall: its height gives the size in title units
      unit = (rb.height * capEm) / VIRAL_REF_CAP_ASS;
      smallUnit = (rs.height * capEm) / VIRAL_REF_CAP_ASS;
      list.push({
        dx: rs.left + rs.width / 2 - (rb.left + rb.width / 2),
        dy: rs.top + rs.height / 2 - (rb.top + rb.height / 2),
        scale: rs.height / rb.height,
      });
    }
    travelRef.current = { key: layoutKey, list, unit, smallUnit };
  };

  /** Draws every word as it is at clip second `t`. `withEntrance`: the words are still coming in. */
  const applyAt = (t: number, withEntrance: boolean) => {
    if (travelRef.current.key !== layoutKey) measure();
    const travel = travelRef.current;
    for (let k = 0; k < wordCount; k++) {
      if (t >= bigGoneAt) {
        applyViralTitleWordState(bigEls.current[k], { ...VIRAL_TITLE_WORD_REST, opacity: 0 }, frameW, travel.unit, null);
        continue;
      }
      const enter = withEntrance ? viralTitleEntranceState(anim, k, wordCount, t) : VIRAL_TITLE_WORD_REST;
      const sh = viralTitleShrinkState(shrink, k, t, morph);
      const tr = travel.list[k];
      const glide =
        tr && (sh.travelX !== 0 || sh.travelY !== 0)
          ? { dx: tr.dx * sh.travelX, dy: tr.dy * sh.travelY, scale: 1 + (tr.scale - 1) * sh.travelX }
          : null;
      applyViralTitleWordState(bigEls.current[k], combine(enter, sh.big), frameW, travel.unit, glide);
      applyViralTitleWordState(smallEls.current[k], sh.small, frameW, travel.smallUnit, null);
    }
  };
  const applyRef = useRef(applyAt);
  applyRef.current = applyAt;
  const getClipSecRef = useRef(getClipSec);
  getClipSecRef.current = getClipSec;

  // Paused: the title as it is at that second, whole (its entrance is only played while the clip plays).
  // Before the page is painted, so a word that must be hidden is never seen for an instant.
  useLayoutEffect(() => {
    if (playing) return;
    applyRef.current(clipSec, false);
  });
  // Playing: every frame, at the video's own second
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let lastT = -1;
    let lastMoveAt = performance.now();
    const tick = () => {
      const t = getClipSecRef.current();
      const now = performance.now();
      if (t !== lastT) {
        lastT = t;
        lastMoveAt = now;
      }
      // A video that is not advancing (still loading, or the phone has not let it start) shows the whole title
      const stalled = now - lastMoveAt > 350;
      applyRef.current(t, t <= entranceEnd + 0.1 && !stalled);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, entranceEnd, layoutKey, anim, shrink, morph?.startSec, morph?.durSec, morph?.staggerSec, bigGoneAt]);

  if (!timeline.big || wordCount === 0) return null;
  return (
    <>
      <ViralStyledTitle
        lines={bigLines}
        frameW={frameW}
        frameH={frameH}
        maxTextWFrac={L.bigTextWFrac}
        maxFontHFrac={L.bigFontHFrac}
        topPx={bigTopPx}
        visible
        docStyle={docStyle}
        controlled
        wordElsRef={bigEls}
      />
      {timeline.small && (
        <ViralStyledTitle
          lines={smallLines}
          frameW={frameW}
          frameH={frameH}
          maxTextWFrac={L.smallTextWFrac}
          maxFontHFrac={L.bigFontHFrac * L.smallFontScale}
          topPx={smallTopPx}
          visible
          docStyle={docStyle}
          controlled
          wordElsRef={smallEls}
          maxFontPx={bigFontPx}
        />
      )}
    </>
  );
};
