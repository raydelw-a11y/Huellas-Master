import React from 'react';
import { ViralPosterTitle, useViralPosterFontPx, viralPosterTextHeightPx } from './ViralPosterTitle';
import { VIRAL_TITLE_LOOK, computeViralCoverTitlePlacement, type ViralFaceBox } from '../utils/viralTitle';
import type { ViralDocStyle } from '../utils/viralStyle';
import hdBadgeUrl from '../assets/brand/hd_badge_9x16.png';

// Cover of a viral clip: the clip's last frame is a still with the big title. Shows the cover as it will be
// exported (picture + title in its usual place, full size) and the frames it can be changed to.

export interface ViralCoverCandidate {
  clipSec: number;
  score: number;
  faces: ViralFaceBox[];
  thumb?: string;
  /** What the frame is called instead of its second ("escena 28"): for frames that are not on the clip's clock */
  label?: string;
}

const COVER_W = 150;
const COVER_H = (COVER_W * 16) / 9;

export const ViralCoverPicker: React.FC<{
  candidates: ViralCoverCandidate[];
  /** The frame the page proposes */
  bestClipSec: number | null;
  /** The frame chosen by hand (undefined = the proposed one) */
  chosenClipSec?: number;
  onChoose: (clipSec: number | undefined) => void;
  titleLines: string[];
  /** Usual top of the title, % of the frame height */
  titleTopPct: number;
  loading: boolean;
  /** The documentary's design (the cover's title is drawn with it); absent, the classic look */
  docStyle?: ViralDocStyle | null;
  /** Where the official logo sits (% of the frame): the gold HD badge mirrors it on the right, as in the export */
  logoXPct?: number;
  logoYPct?: number;
  /** The official logo, when the frames do not carry it already (the export adds it) */
  logo?: { url: string; wPct: number; opacity: number } | null;
  /** A face in the upper half sends the title to the middle, as the exported cover does (default: yes) */
  middleWhenFaceAbove?: boolean;
  /** Many frames (every scene of a documentary): the grid scrolls inside this height */
  gridMaxHeightPx?: number;
  /** Shown under the frames (the trailer's framing slider and its «all the scenes» button) */
  extra?: React.ReactNode;
}> = ({ candidates, bestClipSec, chosenClipSec, onChoose, titleLines, titleTopPct, loading, docStyle, logoXPct, logoYPct, logo, middleWhenFaceAbove, gridMaxHeightPx, extra }) => {
  const activeSec =
    typeof chosenClipSec === 'number' && candidates.some((c) => c.clipSec === chosenClipSec)
      ? chosenClipSec
      : bestClipSec;
  const active = candidates.find((c) => c.clipSec === activeSec) || null;
  const fontPx = useViralPosterFontPx(
    titleLines,
    COVER_W,
    COVER_H,
    VIRAL_TITLE_LOOK.bigTextWFrac,
    VIRAL_TITLE_LOOK.bigFontHFrac,
    docStyle
  );
  const place = computeViralCoverTitlePlacement({
    defaultTopFrac: titleTopPct / 100,
    textHeightFrac: viralPosterTextHeightPx(titleLines.length, fontPx, docStyle) / COVER_H,
    faces: active ? active.faces : [],
    middleWhenFaceAbove,
  });
  const topPx = COVER_H * place.topFrac;
  const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
  const nameOf = (sec: number) => candidates.find((c) => c.clipSec === sec)?.label || mmss(sec);

  if (candidates.length === 0) {
    return (
      <p className="text-[11px] text-slate-400 italic px-1">
        {loading
          ? 'Buscando los mejores fotogramas del clip para la portada…'
          : 'La portada se elegirá sola al exportar (aún no se pudieron leer fotogramas de este clip).'}
      </p>
    );
  }
  return (
    <div className="flex gap-3 items-start">
      <div
        className="relative shrink-0 rounded-lg overflow-hidden bg-black border border-amber-500/40"
        style={{ width: COVER_W, height: COVER_H }}
      >
        {active?.thumb && <img src={active.thumb} alt="Portada del clip" className="absolute inset-0 w-full h-full object-cover" />}
        {logo?.url && (
          <img
            src={logo.url}
            alt=""
            className="absolute pointer-events-none"
            style={{ left: `${logoXPct ?? 2.9}%`, top: `${logoYPct ?? 3.8}%`, width: `${logo.wPct}%`, opacity: logo.opacity }}
          />
        )}
        {/* Gold HD badge, top right: same size (430/3072 of the width) and place as on the exported cover */}
        <img
          src={hdBadgeUrl}
          alt=""
          className="absolute pointer-events-none"
          style={{ right: `${logoXPct ?? 2.9}%`, top: `${(logoYPct ?? 3.8) + 1}%`, width: `${(430 / 3072) * 100}%` }}
        />
        <ViralPosterTitle
          lines={titleLines}
          frameW={COVER_W}
          frameH={COVER_H}
          maxTextWFrac={VIRAL_TITLE_LOOK.bigTextWFrac * place.scale}
          maxFontHFrac={VIRAL_TITLE_LOOK.bigFontHFrac * place.scale}
          topPx={topPx}
          visible
          docStyle={docStyle}
        />
      </div>
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] text-slate-300">
            {typeof chosenClipSec === 'number' && activeSec === chosenClipSec
              ? `Elegida a mano (${nameOf(chosenClipSec)})`
              : `Elegida por la página${activeSec !== null ? ` (${nameOf(activeSec)})` : ''}`}
          </span>
          {typeof chosenClipSec === 'number' && (
            <button
              type="button"
              onClick={() => onChoose(undefined)}
              className="text-[11px] text-amber-300 hover:text-amber-200 cursor-pointer"
            >
              Volver a la automática
            </button>
          )}
        </div>
        <div
          className={`grid grid-cols-6 gap-1${gridMaxHeightPx ? ' overflow-y-auto pr-1' : ''}`}
          style={gridMaxHeightPx ? { maxHeight: gridMaxHeightPx } : undefined}
        >
          {candidates.map((c) => {
            const isActive = c.clipSec === activeSec;
            return (
              <button
                key={c.clipSec}
                type="button"
                onClick={() => onChoose(c.clipSec === bestClipSec ? undefined : c.clipSec)}
                title={`Usar el fotograma ${c.label ? `de la ${c.label}` : `del segundo ${mmss(c.clipSec)}`}${c.clipSec === bestClipSec ? ' (propuesto)' : ''}`}
                className={`relative rounded overflow-hidden border cursor-pointer ${
                  isActive ? 'border-amber-400 ring-1 ring-amber-400' : 'border-slate-700 hover:border-slate-500'
                }`}
                style={{ aspectRatio: '9 / 16' }}
              >
                {c.thumb && <img src={c.thumb} alt="" className="absolute inset-0 w-full h-full object-cover" />}
                {c.clipSec === bestClipSec && (
                  <span className="absolute bottom-0 inset-x-0 bg-amber-400 text-slate-950 text-[9px] font-black leading-tight text-center">
                    ★
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <p className="text-[11px] text-slate-400 italic">
          Toca otro fotograma para cambiar la portada. ★ es el que propone la página.
        </p>
        {extra}
      </div>
    </div>
  );
};
