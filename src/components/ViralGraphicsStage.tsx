import React, { useEffect, useRef, useState } from 'react';
import DocGraphicsLayer from './DocGraphicsLayer';
import type { DocGraphicsDesign } from '../utils/docGraphicsDesign';
import { DOC_GRAPHICS_STAGE_HEIGHT, graphicEndSec, stageWidthFor } from '../utils/docGraphics';
import type { ViralPlacedGraphic } from '../utils/viralGraphics';

// The documentary's graphics over the Viral Clips preview: the editor's own painter (DocGraphicsLayer) on its
// 520-px stage, scaled to the preview frame, each graphic moved to the place worked out for this clip
// (src/utils/viralGraphics.ts). While the clip plays it reads the clip's clock on every frame, but only
// redraws while a graphic is on screen (letters are typed one by one, so the captions' clock is too coarse).

interface ViralGraphicsStageProps {
  placed: ViralPlacedGraphic[];
  /** Height of the preview frame in px (its width is 9/16 of it) */
  frameH: number;
  /** Clip second when paused (the same one the captions use) */
  clipSec: number;
  playing: boolean;
  /** Clip second read straight from the player */
  getClipSec: () => number;
  /** The documentary's own graphics design (colours + fonts); absent = today's look */
  design?: DocGraphicsDesign | null;
}

export const ViralGraphicsStage: React.FC<ViralGraphicsStageProps> = ({ placed, frameH, clipSec, playing, getClipSec, design }) => {
  const [liveSec, setLiveSec] = useState<number>(clipSec);
  const getClipSecRef = useRef(getClipSec);
  getClipSecRef.current = getClipSec;
  useEffect(() => {
    if (!playing) setLiveSec(clipSec);
  }, [clipSec, playing]);
  useEffect(() => {
    if (!playing || placed.length === 0) return;
    let raf = 0;
    let wasLive = false;
    const tick = () => {
      const t = getClipSecRef.current();
      const live = placed.some((p) => t >= p.graphic.startSec - 0.05 && t <= graphicEndSec(p.graphic) + 0.05);
      // One more redraw after the last graphic leaves, so it is cleared
      if (live || wasLive) setLiveSec(t);
      wasLive = live;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, placed]);

  const stageH = DOC_GRAPHICS_STAGE_HEIGHT;
  const stageW = stageWidthFor('9:16');
  const live = placed.filter((p) => liveSec >= p.graphic.startSec && liveSec <= graphicEndSec(p.graphic));
  if (live.length === 0 || !(frameH > 0)) return null;
  return (
    <div className="absolute inset-0 z-[15] overflow-hidden pointer-events-none">
      <div
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          width: stageW,
          height: stageH,
          transform: `scale(${(frameH / stageH).toFixed(5)})`,
          transformOrigin: 'top left',
        }}
      >
        {live.map((p) => (
          <div
            key={p.graphic.id}
            style={{ position: 'absolute', inset: 0, transform: `translateY(${(p.dyFrac * stageH).toFixed(2)}px)` }}
          >
            <DocGraphicsLayer graphics={[p.graphic]} t={liveSec} aspect="9:16" stageW={stageW} stageH={stageH} design={design} />
          </div>
        ))}
      </div>
    </div>
  );
};
