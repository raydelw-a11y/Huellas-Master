import React, { useEffect, useMemo, useState } from 'react';
import leagueGothicUrl from '../assets/fonts/LeagueGothic.ttf';
import {
  DOC_GRAPHIC_COLORS,
  DOC_GRAPHIC_FONT_METRICS,
  DOC_GRAPHIC_TEXT_SHADOW,
  graphicAlpha,
  graphicEndSec,
  graphicShowsInAspect,
  isGraphicDrawable,
  layoutDateCard,
  layoutQuoteCard,
  layoutRoute,
  layoutCircleMark,
  circleProgress,
  layoutNameTag,
  layoutThesisCard,
  layoutStamp,
  stampMarkPolygons,
  layoutSourceCredit,
  SOURCE_CREDIT_BG_OPACITY,
  SOURCE_CREDIT_BORDER_OPACITY,
  stampPose,
  routeHeadAt,
  routeIconPolygons,
  type DocGraphic,
  type DocGraphicFontName,
  type DocGraphicMeasure,
  type GraphicTextRow,
} from '../utils/docGraphics';
import {
  docGraphicFadeSec,
  docGraphicFontForRole,
  docGraphicPalette,
  docGraphicsFontByAss,
  mapDocGraphicColor,
  resolveDocGraphicFont,
  withDocGraphicsDesignMeasure,
  type DocGraphicPalette,
  type DocGraphicsDesign,
  type DocGraphicsFontDef,
} from '../utils/docGraphicsDesign';
import { ensureViralFont } from '../utils/viralFonts';
import type { ViralFontDef } from '../utils/viralStyle';

// Viewer painter of the documentary graphics: SVG on the editor's canonical 520-px stage, drawn from the
// same layout as the exported video (server/docGraphicsAss.ts). Text widths come from the browser's own
// fonts (Georgia, League Gothic), heights from the TTF metrics libass uses.

const FONT_STYLE_ID = 'huellas-league-gothic-face';

function ensureLeagueGothicFace() {
  if (typeof document === 'undefined' || document.getElementById(FONT_STYLE_ID)) return;
  const st = document.createElement('style');
  st.id = FONT_STYLE_ID;
  st.textContent = `@font-face{font-family:'League Gothic';src:url(${leagueGothicUrl}) format('truetype');font-display:swap;}`;
  document.head.appendChild(st);
}

let measureCanvas: HTMLCanvasElement | null = null;
// Any family: the three classic ones or a design's (docGraphicsDesign.ts)
const fontIsBold = (font: string): boolean =>
  (DOC_GRAPHIC_FONT_METRICS as Record<string, { bold: boolean }>)[font]?.bold ?? docGraphicsFontByAss(font)?.bold ?? false;
const cssFont = (font: string, px: number) => `${fontIsBold(font) ? 'bold ' : ''}${px}px "${font}"`;

export const browserGraphicMeasure: DocGraphicMeasure = (text, font: string, px) => {
  if (typeof document === 'undefined') return String(text || '').length * px * 0.5;
  if (!measureCanvas) measureCanvas = document.createElement('canvas');
  const ctx = measureCanvas.getContext('2d');
  if (!ctx) return String(text || '').length * px * 0.5;
  ctx.font = cssFont(font, px);
  return ctx.measureText(String(text || '')).width;
};

/** True once League Gothic is ready to measure (widths taken before that would come from a fallback face). */
export function useDocGraphicFontsReady(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    ensureLeagueGothicFace();
    let alive = true;
    try {
      Promise.all([
        (document as any).fonts?.load(`40px "League Gothic"`),
        (document as any).fonts?.load(`bold 15px Georgia`),
      ])
        .then(() => alive && setReady(true))
        .catch(() => alive && setReady(true));
    } catch {
      setReady(true);
    }
    return () => {
      alive = false;
    };
  }, []);
  return ready;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** Baseline of a row whose line box (libass \an5 / \an4) is centred on yCenter. */
function baselineOf(m: { heightRatio: number; ascentRatio: number }, px: number, yCenter: number): number {
  return yCenter - (m.heightRatio * px) / 2 + m.ascentRatio * px;
}

/** CSS family of a font (the classic ones keep their exact fallbacks). */
function cssFamilyOf(f: DocGraphicsFontDef): string {
  if (f.id === 'league_gothic') return '"League Gothic"';
  if (f.id === 'courier_new') return '"Courier New", Courier, monospace';
  if (f.id === 'georgia') return 'Georgia, serif';
  return `"${f.ass}"`;
}

/** Loads the design's fonts from the Mac; the returned value changes each time one becomes ready. */
function useDesignFontsTick(design: DocGraphicsDesign | null | undefined): number {
  const [tick, setTick] = useState(0);
  const key = design ? `${design.posterFont}|${design.textFont}|${design.nameFont}` : '';
  useEffect(() => {
    if (!design) return;
    let alive = true;
    const timers: number[] = [];
    (['poster', 'text', 'name'] as const).forEach((role) => {
      const f = docGraphicFontForRole(role, design);
      if (!f.webFile) return;
      const asViral = { id: f.id, label: f.label, ass: f.ass, file: f.webFile } as ViralFontDef;
      const state = ensureViralFont(asViral, () => alive && setTick((t) => t + 1));
      // The Mac was not reachable: try again later
      if (state === 'failed') timers.push(window.setTimeout(() => alive && setTick((t) => t + 1), 21000));
    });
    return () => {
      alive = false;
      timers.forEach((t) => window.clearTimeout(t));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);
  return tick;
}

function TextRow({
  row,
  t,
  withShadow,
  opacity = 1,
  design,
  pal,
}: {
  row: GraphicTextRow;
  t: number;
  withShadow: boolean;
  opacity?: number;
  design?: DocGraphicsDesign | null;
  pal: DocGraphicPalette;
}) {
  const chars = Array.from(row.text);
  let cut = chars.length;
  if (row.charAppear && row.charAppear.length === chars.length) {
    cut = 0;
    for (let i = 0; i < chars.length; i++) if (row.charAppear[i] <= t) cut = i + 1;
    if (cut === 0) return null;
  }
  let rowOpacity = opacity;
  if (row.appearSec !== undefined) {
    if (t < row.appearSec) return null;
    const f = row.appearFadeSec || 0;
    rowOpacity *= f > 0 ? clamp01((t - row.appearSec) / f) : 1;
  }
  const visible = chars.slice(0, cut).join('');
  const hidden = chars.slice(cut).join('');
  const rf = resolveDocGraphicFont(row.font, row.fontPx, design);
  const common = {
    x: row.x,
    textAnchor: row.anchor,
    fontFamily: cssFamilyOf(rf.font),
    fontWeight: rf.font.bold ? 700 : 400,
    fontSize: rf.px,
    letterSpacing: `${row.letterSpacingEm}em`,
    style: { whiteSpace: 'pre' as const, fontKerning: 'normal' as const },
  };
  const y = baselineOf(rf.font, rf.px, row.yCenter);
  const body = (
    <>
      <tspan>{visible}</tspan>
      {hidden ? <tspan fillOpacity={0}>{hidden}</tspan> : null}
    </>
  );
  return (
    <g opacity={rowOpacity}>
      {withShadow &&
        DOC_GRAPHIC_TEXT_SHADOW.map((sh, i) => (
          <text
            key={`s${i}`}
            {...common}
            y={y + sh.dy}
            fill="#000"
            fillOpacity={sh.alpha}
            style={{ ...common.style, filter: `blur(${Math.max(0.5, sh.blur / 2)}px)` }}
          >
            {body}
          </text>
        ))}
      <text {...common} y={y} fill={mapDocGraphicColor(row.color, pal)}>
        {body}
      </text>
    </g>
  );
}

export interface DocGraphicsLayerProps {
  graphics: DocGraphic[];
  /** Timeline second of the playhead. */
  t: number;
  aspect: '16:9' | '9:16';
  stageW: number;
  stageH: number;
  /** Route whose points are being placed: drawn complete with its point handles. */
  editingRouteId?: string | null;
  /** The documentary's own graphics design (colours + fonts); absent = today's look */
  design?: DocGraphicsDesign | null;
}

export default function DocGraphicsLayer({ graphics, t, aspect, stageW, stageH, editingRouteId, design }: DocGraphicsLayerProps) {
  const fontsReady = useDocGraphicFontsReady();
  const designFontsTick = useDesignFontsTick(design);
  const pal = useMemo(() => docGraphicPalette(design), [design]);
  const measure = useMemo(() => withDocGraphicsDesignMeasure(browserGraphicMeasure, design), [design]);
  // The design's fade (Etapa 12); the classic one without a design
  const fade = useMemo(() => (design ? docGraphicFadeSec(design) : undefined), [design]);
  const shown = useMemo(
    () =>
      (Array.isArray(graphics) ? graphics : []).filter(
        (g) => graphicShowsInAspect(g, aspect) && (isGraphicDrawable(g) || g.kind === 'route_map')
      ),
    [graphics, aspect]
  );
  const layouts = useMemo(() => {
    const m = new Map<string, any>();
    for (const g of shown) {
      if (g.kind === 'date_card') m.set(g.id, layoutDateCard(g, stageW, stageH, measure));
      else if (g.kind === 'quote_card') m.set(g.id, layoutQuoteCard(g, stageW, stageH, measure));
      else if (g.kind === 'route_map') m.set(g.id, layoutRoute(g, stageW, stageH, measure.motion));
      else if (g.kind === 'circle_mark') m.set(g.id, layoutCircleMark(g, stageW, stageH, measure.motion));
      else if (g.kind === 'name_tag') m.set(g.id, layoutNameTag(g, stageW, stageH, measure, aspect));
      else if (g.kind === 'thesis_card') m.set(g.id, layoutThesisCard(g, stageW, stageH, measure));
      else if (g.kind === 'stamp') m.set(g.id, layoutStamp(g, stageW, stageH, measure));
      else if (g.kind === 'source_credit') m.set(g.id, layoutSourceCredit(g, stageW, stageH, measure));
    }
    return m;
    // fontsReady / designFontsTick: re-measure once the fonts have loaded
  }, [shown, stageW, stageH, fontsReady, designFontsTick, aspect, measure]);

  const live = shown.filter(
    (g) => (t >= g.startSec && t <= graphicEndSec(g)) || g.id === editingRouteId
  );
  if (live.length === 0) return null;

  return (
    <svg
      className="absolute inset-0 pointer-events-none"
      width={stageW}
      height={stageH}
      viewBox={`0 0 ${stageW} ${stageH}`}
      style={{ overflow: 'visible' }}
    >
      {live.map((g) => {
        const editing = g.id === editingRouteId;
        // While being placed, a graphic is shown complete (as it looks once all its animation has run)
        const tv = editing && g.kind !== 'route_map' ? graphicEndSec(g) - 0.5 : t;
        const alpha = editing ? 1 : graphicAlpha(g, t, fade);
        const lay = layouts.get(g.id);
        if (g.kind === 'date_card' && lay) {
          const L = lay as ReturnType<typeof layoutDateCard>;
          const R = L.rule;
          const ruleP = R ? clamp01((t - R.t0) / Math.max(0.01, R.t1 - R.t0)) : 0;
          const ruleW = R ? R.w * ruleP : 0;
          return (
            <g key={g.id} opacity={alpha}>
              {R && ruleW > 0.5 && (
                <rect
                  x={R.anchor === 'middle' ? R.x - ruleW / 2 : R.x}
                  y={R.y}
                  width={ruleW}
                  height={R.h}
                  fill={pal.dateGold}
                />
              )}
              {L.rows.map((row, i) => (
                <TextRow key={i} row={row} t={t} withShadow design={design} pal={pal} />
              ))}
            </g>
          );
        }
        if (g.kind === 'quote_card' && lay) {
          const L = lay as ReturnType<typeof layoutQuoteCard>;
          const left = L.cx - L.w / 2;
          const top = L.cy - L.h / 2;
          return (
            <g key={g.id} opacity={alpha} transform={`rotate(${L.angle} ${L.cx} ${L.cy})`}>
              <rect
                x={left}
                y={top + 8}
                width={L.w}
                height={L.h}
                fill="#000"
                fillOpacity={0.55}
                style={{ filter: 'blur(8px)' }}
              />
              <rect x={left} y={top} width={L.w} height={L.h} fill={pal.paper} />
              <rect
                x={left + 5}
                y={top + 5}
                width={L.w - 10}
                height={L.h - 10}
                fill="none"
                stroke={pal.paperEdge}
                strokeOpacity={0.7}
                strokeWidth={1.6}
              />
              {L.highlights.map((h, i) => {
                const p = clamp01((t - h.t0) / Math.max(0.01, h.t1 - h.t0));
                if (p <= 0) return null;
                return (
                  <rect
                    key={i}
                    x={h.x}
                    y={h.y}
                    width={h.w * p}
                    height={h.h}
                    fill={pal.marker}
                    fillOpacity={0.62}
                  />
                );
              })}
              {[...L.quoteRows, ...L.sourceRows].map((row, i) => (
                <TextRow key={i} row={row} t={t} withShadow={false} design={design} pal={pal} />
              ))}
            </g>
          );
        }
        if (g.kind === 'route_map') {
          const L = lay as ReturnType<typeof layoutRoute>;
          if (!L) {
            // Fewer than two points: show the ones placed so far while editing
            return editing ? (
              <g key={g.id}>
                {g.points.map((p, i) => (
                  <circle
                    key={i}
                    cx={(p.xPct / 100) * stageW}
                    cy={(p.yPct / 100) * stageH}
                    r={5}
                    fill={pal.routeDot}
                    stroke={pal.routeOutline}
                    strokeWidth={1.5}
                  />
                ))}
              </g>
            ) : null;
          }
          const tt = editing ? L.drawEnd + 0.01 : t;
          const head = routeHeadAt(L, Math.min(tt, L.drawEnd));
          const polys = tt >= L.drawStart ? routeIconPolygons(L.icon, L.iconSize, head.x, head.y, head.angle) : [];
          const sw = L.outlineWidth * 2;
          const labelRow: GraphicTextRow | null = L.label
            ? {
                text: L.label.text,
                font: 'Georgia',
                fontPx: L.label.fontPx,
                letterSpacingEm: 0.08,
                color: DOC_GRAPHIC_COLORS.labelText,
                anchor: 'middle',
                x: L.label.x,
                yCenter: L.label.y,
                appearSec: L.label.appearSec,
                appearFadeSec: 0.4,
              }
            : null;
          const startLabelRow: GraphicTextRow | null = L.startLabel
            ? {
                text: L.startLabel.text,
                font: 'Georgia',
                fontPx: L.startLabel.fontPx,
                letterSpacingEm: 0.08,
                color: DOC_GRAPHIC_COLORS.labelText,
                anchor: 'middle',
                x: L.startLabel.x,
                yCenter: L.startLabel.y,
                appearSec: L.startLabel.appearSec,
                appearFadeSec: 0.4,
              }
            : null;
          return (
            <g key={g.id} opacity={alpha}>
              {L.dashes
                .filter((d) => d.appearSec <= tt)
                .map((d, i) => (
                  <g key={i}>
                    {d.pieces.map((p, j) => {
                      const len = Math.hypot(p.x2 - p.x1, p.y2 - p.y1) || 1;
                      const nx = (-(p.y2 - p.y1) / len) * (L.lineWidth / 2);
                      const ny = ((p.x2 - p.x1) / len) * (L.lineWidth / 2);
                      const pts = `${p.x1 + nx},${p.y1 + ny} ${p.x2 + nx},${p.y2 + ny} ${p.x2 - nx},${p.y2 - ny} ${p.x1 - nx},${p.y1 - ny}`;
                      return (
                        <polygon
                          key={j}
                          points={pts}
                          fill={pal.route}
                          stroke={pal.routeOutline}
                          strokeOpacity={0.81}
                          strokeWidth={sw}
                          strokeLinejoin="round"
                          style={{ paintOrder: 'stroke' }}
                        />
                      );
                    })}
                  </g>
                ))}
              {tt >= L.startDot.appearSec && (
                <circle
                  cx={L.startDot.x}
                  cy={L.startDot.y}
                  r={L.startDot.r}
                  fill={pal.routeDot}
                  stroke={pal.routeOutline}
                  strokeWidth={3}
                  style={{ paintOrder: 'stroke' }}
                />
              )}
              {tt >= L.drawStart && L.icon === 'dot' && (
                <circle
                  cx={head.x}
                  cy={head.y}
                  r={5}
                  fill={pal.route}
                  stroke={pal.routeOutline}
                  strokeWidth={3}
                  style={{ paintOrder: 'stroke' }}
                />
              )}
              {polys.map((poly, i) => (
                <polygon
                  key={`ic${i}`}
                  points={poly.map(([x, y]) => `${x},${y}`).join(' ')}
                  fill="#f8f1e0"
                  stroke={pal.routeOutline}
                  strokeWidth={2.8}
                  strokeLinejoin="round"
                  style={{ paintOrder: 'stroke' }}
                />
              ))}
              {startLabelRow && <TextRow row={startLabelRow} t={editing ? Number.MAX_SAFE_INTEGER : t} withShadow design={design} pal={pal} />}
              {labelRow && <TextRow row={labelRow} t={editing ? Number.MAX_SAFE_INTEGER : t} withShadow design={design} pal={pal} />}
              {editing &&
                L.pts.map((p, i) => (
                  <g key={`h${i}`}>
                    <circle cx={p.x} cy={p.y} r={6} fill="none" stroke="#fff" strokeWidth={1.5} />
                    <text x={p.x + 8} y={p.y - 6} fontSize={10} fill="#fff" fontWeight={700} style={{ paintOrder: 'stroke' }} stroke="#000" strokeWidth={2}>
                      {i + 1}
                    </text>
                  </g>
                ))}
            </g>
          );
        }
        if (g.kind === 'circle_mark' && lay) {
          const C = lay as ReturnType<typeof layoutCircleMark>;
          const prog = editing ? 1 : circleProgress(C, tv);
          if (prog <= 0 && !editing) return null;
          const count = Math.max(2, Math.ceil(prog * (C.pts.length - 1)) + 1);
          return (
            <g key={g.id} opacity={editing ? 1 : alpha}>
              <polyline
                points={C.pts
                  .slice(0, count)
                  .map((p) => `${p.x},${p.y}`)
                  .join(' ')}
                fill="none"
                stroke={pal.redInk}
                strokeOpacity={0.97}
                strokeWidth={C.width}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          );
        }
        if (g.kind === 'name_tag' && lay) {
          const N = lay as ReturnType<typeof layoutNameTag>;
          const b = N.box;
          const lineP = N.line ? clamp01((tv - N.line.t0) / Math.max(0.01, N.line.t1 - N.line.t0)) : 0;
          return (
            <g key={g.id} opacity={alpha}>
              {N.line && lineP > 0 && (
                <>
                  <line
                    x1={N.line.x1}
                    y1={N.line.y1}
                    x2={N.line.x1 + (N.line.x2 - N.line.x1) * lineP}
                    y2={N.line.y1 + (N.line.y2 - N.line.y1) * lineP}
                    stroke={pal.redInk}
                    strokeWidth={2.2}
                  />
                  {lineP >= 1 && <circle cx={N.line.x2} cy={N.line.y2} r={3.5} fill={pal.redInk} />}
                </>
              )}
              <g transform={`rotate(${b.angle} ${b.x + b.w / 2} ${b.y + b.h / 2})`}>
                <rect x={b.x} y={b.y + 3} width={b.w} height={b.h} fill="#000" fillOpacity={0.45} style={{ filter: 'blur(2.5px)' }} />
                <rect x={b.x} y={b.y} width={b.w} height={b.h} fill={pal.tape} fillOpacity={0.92} />
                {N.icon && (
                  <g opacity={clamp01((tv - N.icon.appearSec) / 0.25)}>
                    {N.icon.polygons.map((poly, i) => (
                      <polygon
                        key={`ti${i}`}
                        points={poly.map(([x, y]) => `${x},${y}`).join(' ')}
                        fill={pal.tapeText}
                        strokeLinejoin="round"
                      />
                    ))}
                  </g>
                )}
                {N.rows.map((row, i) => (
                  <TextRow key={i} row={row} t={tv} withShadow={false} design={design} pal={pal} />
                ))}
              </g>
            </g>
          );
        }
        if (g.kind === 'thesis_card' && lay) {
          const T = lay as ReturnType<typeof layoutThesisCard>;
          const P = T.panel;
          return (
            <g key={g.id} opacity={alpha}>
              <rect x={P.x} y={P.y} width={P.w} height={P.h} fill={pal.thesisPanel} fillOpacity={0.72} />
              <rect
                x={P.x + 4}
                y={P.y + 4}
                width={P.w - 8}
                height={P.h - 8}
                fill="none"
                stroke={pal.dateGold}
                strokeOpacity={0.6}
                strokeWidth={1.6}
              />
              {T.oldRows.map((row, i) => (
                <TextRow key={`o${i}`} row={row} t={tv} withShadow={false} design={design} pal={pal} />
              ))}
              {T.strikes.map((sk, i) => {
                const p = clamp01((tv - sk.t0) / Math.max(0.01, sk.t1 - sk.t0));
                return p > 0 ? (
                  <rect key={`s${i}`} x={sk.x} y={sk.y - 1.5} width={sk.w * p} height={3} fill={pal.redInk} />
                ) : null;
              })}
              {T.newRows.map((row, i) => (
                <TextRow key={`n${i}`} row={row} t={tv} withShadow={false} design={design} pal={pal} />
              ))}
            </g>
          );
        }
        if (g.kind === 'stamp' && lay) {
          const S = lay as ReturnType<typeof layoutStamp>;
          const pose = stampPose(S, tv);
          if (pose.alpha <= 0) return null;
          const cx = S.cx + pose.dx;
          const cy = S.cy + pose.dy;
          const w = S.w * pose.scale;
          const h = S.h * pose.scale;
          const sf = resolveDocGraphicFont('League Gothic', S.fontPx * pose.scale, design);
          const m = sf.font;
          const px = sf.px;
          return (
            <g key={g.id} opacity={alpha * pose.alpha} transform={`rotate(${S.angle} ${cx} ${cy})`}>
              <rect x={cx - w / 2} y={cy - h / 2} width={w} height={h} fill="none" stroke={pal.stampInk} strokeWidth={6 * pose.scale} />
              <rect
                x={cx - w / 2 + 6 * pose.scale}
                y={cy - h / 2 + 6 * pose.scale}
                width={w - 12 * pose.scale}
                height={h - 12 * pose.scale}
                fill="none"
                stroke={pal.stampInk}
                strokeWidth={2.8 * pose.scale}
              />
              {S.mark &&
                stampMarkPolygons(S.mark.kind, S.mark.size * pose.scale, cx + S.mark.dx * pose.scale, cy).map((poly, pi) => (
                  <polygon key={`m${pi}`} points={poly.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')} fill={pal.stampInk} />
                ))}
              {S.text && (
                <text
                  x={cx + (S.textDx || 0) * pose.scale}
                  y={cy - (m.heightRatio * px) / 2 + m.ascentRatio * px}
                  textAnchor="middle"
                  fontFamily={cssFamilyOf(sf.font)}
                  fontWeight={sf.font.bold ? 700 : 400}
                  fontSize={px}
                  letterSpacing="0.06em"
                  fill={pal.stampInk}
                  style={{ whiteSpace: 'pre' }}
                >
                  {S.text}
                </text>
              )}
            </g>
          );
        }
        if (g.kind === 'source_credit' && lay) {
          const C = lay as ReturnType<typeof layoutSourceCredit>;
          return (
            <g key={g.id} opacity={alpha}>
              <rect
                x={C.box.x}
                y={C.box.y}
                width={C.box.w}
                height={C.box.h}
                rx={C.box.r}
                fill="#090d14"
                fillOpacity={SOURCE_CREDIT_BG_OPACITY}
                stroke="#ffffff"
                strokeOpacity={SOURCE_CREDIT_BORDER_OPACITY}
                strokeWidth={Math.max(1, stageH * 0.0014)}
              />
              <TextRow row={C.row} t={tv} withShadow opacity={C.opacity} design={design} pal={pal} />
            </g>
          );
        }
        return null;
      })}
    </svg>
  );
}
