import React, { useEffect, useMemo, useRef, useState } from 'react';
import DocGraphicsLayer from './DocGraphicsLayer';
import { ViralTitleStage } from './ViralTitleStage';
import { ViralCaptionLine } from './ViralCaptionLine';
import {
  CLASSIC_DOC_GRAPHICS_DESIGN,
  DOC_GRAPHICS_MOTION_OPTIONS,
  DOC_GRAPHICS_PALETTES,
  docDesignColorWarnings,
  docGraphicsDesignOf,
  docGraphicsDesignSignature,
  docGraphicsFontById,
  docGraphicsFontsFor,
  normalizeDocGraphicsDesign,
  savedDocDesign,
  usedDocGraphicsSignatures,
  type DocDesignFormats,
  type DocDesignLook,
  type DocGraphicsDesign,
  type DocGraphicsMotion,
  type SavedDocGraphicsDesign,
} from '../utils/docGraphicsDesign';
import { stageWidthFor, DOC_GRAPHICS_STAGE_HEIGHT, type DocGraphic } from '../utils/docGraphics';
import { viralStyleFromDocDesign } from '../utils/sharedDocDesign';
import {
  VIRAL_CAPTION_ANIMS,
  VIRAL_CAPTION_EDGES,
  VIRAL_CAPTION_SIZES,
  VIRAL_OUTLINES,
  VIRAL_SHADOWS,
  VIRAL_TEXTURES,
  VIRAL_TITLE_ANIMS,
  VIRAL_TITLE_SHRINKS,
  applyViralTitleCaseToLine,
  viralFontById,
  viralTitleShrinkSpec,
} from '../utils/viralStyle';
import { buildViralSmallTitleLines, computeViralTitleTimeline, splitViralTitleLines } from '../utils/viralTitle';
import { useViralFontTick, viralFontCssFamily, viralFontCssWeight, viralFontMetrics } from '../utils/viralFonts';
import {
  trailerCardLeagueSize,
  trailerCardMotion,
  trailerCardState,
  trailerFontSizeFor,
  trailerTextLookFor,
} from '../utils/trailerLook';

// ETAPA 12 «Diseño» (user, 12/13/2026): ONE design per documentary, the only source of the look of its 16:9 video,
// its Viral Clips and its trailers. Three parts (16:9, Viral Clips, Tráileres), each with a moving preview drawn the
// way the export draws it. Letters and colours are the same design in the three parts: changing one in a part
// changes it in the others; what belongs to one format only (sizes, one word per caption) is set in its part.

type Part = 'wide' | 'clips' | 'trailer';

export interface DesignStageProps {
  doc: any;
  documentaries: any[];
  /** Saves the documentary's design (null: no design) */
  onSave: (saved: SavedDocGraphicsDesign | null) => void;
  /** Asks Gemini Web for the whole design (in the documentary's Gemini chat) */
  onAskGemini: () => void;
}

const selCls =
  'w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-amber-500 disabled:opacity-50';
const btnCls =
  'px-3 py-1.5 rounded-lg border text-xs font-bold transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed';

const COLOR_FIELDS: Array<{ key: 'paper' | 'accent' | 'tape' | 'mark' | 'highlight'; label: string; hint: string }> = [
  { key: 'paper', label: 'Papel', hint: 'Título y subtítulos de clips y tráileres, tarjetas negras del tráiler y tarjetas de cita del 16:9' },
  { key: 'accent', label: 'Destacado', hint: 'Fechas, última línea del título, palabra que se dice, rutas del mapa y años del tráiler' },
  { key: 'tape', label: 'Cinta', hint: 'Etiquetas de nombre y panel de la tesis (oscura)' },
  { key: 'mark', label: 'Tinta', hint: 'Círculos, tachones, sellos y la línea que señala a la persona' },
  { key: 'highlight', label: 'Resaltador', hint: 'Subrayado de las citas' },
];
const NAME_TAG_SIZES = [0.85, 0.9, 1, 1.1, 1.2, 1.3];
const CARD_SIZES = [0.8, 0.9, 1, 1.1, 1.2];
const pct = (v: number) => `${Math.round(v * 100)}%`;

/** A clock that loops over `loopSec` while the part is shown (the previews move on their own). */
function useLoopClock(loopSec: number, offsetRef: React.MutableRefObject<number>) {
  const [t, setT] = useState(0);
  const startRef = useRef(performance.now());
  const tRef = useRef(0);
  useEffect(() => {
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      if (offsetRef.current >= 0) {
        startRef.current = now - offsetRef.current * 1000;
        offsetRef.current = -1;
      }
      const sec = (((now - startRef.current) / 1000) % loopSec + loopSec) % loopSec;
      tRef.current = sec;
      // ~30 frames a second is enough for the SVG / CSS pieces
      if (now - last > 33) {
        last = now;
        setT(sec);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [loopSec]);
  return { t, getT: () => tRef.current };
}

/** The documentary's title without its «Video 33» / «Reel 65» / «Ep. 13» label */
function cleanTitle(doc: any): string {
  // (the documentary's name, not its long topic: the clips' titles are short)
  const raw = String(doc?.title || doc?.topic || 'Título del documental').trim();
  return raw.replace(/^\s*(?:video|reel|ep\.?|episodio)\s*\d+\s*[—–:-]?\s*/i, '').trim() || raw;
}
function sampleWords(doc: any, n: number): string[] {
  const words = String(doc?.voiceoverScript || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[«»"“”]/g, '')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => /[a-záéíóúñü0-9]/i.test(w));
  const base = words.length >= n ? words.slice(0, n) : 'Nadie imaginó lo que estaba a punto de ocurrir aquella mañana en el puerto'.split(' ');
  return base.slice(0, n);
}
function sampleYear(doc: any): string {
  // Its own first date card, else a four-digit year of its time
  const own = (Array.isArray(doc?.docGraphics) ? doc.docGraphics : []).find((g: any) => g?.kind === 'date_card' && String(g.line1 || '').trim());
  if (own) return String(own.line1).trim();
  const m = String(doc?.historicalTime || '').match(/\b(1\d{3}|20\d{2})\b/);
  return m ? m[1] : '1883';
}

// ---------------------------------------------------------------------------------------------------
// Previews
// ---------------------------------------------------------------------------------------------------

const SHOT_BG =
  'radial-gradient(120% 90% at 30% 25%, rgba(214,170,110,0.55) 0%, rgba(90,60,40,0.7) 38%, rgba(20,16,14,1) 80%), linear-gradient(160deg,#3a2c22,#0d0b0a)';

function WidePreview({ doc, design }: { doc: any; design: DocGraphicsDesign }) {
  const W = 560;
  const stageW = stageWidthFor('16:9');
  const k = W / stageW;
  const H = DOC_GRAPHICS_STAGE_HEIGHT * k;
  const jumpRef = useRef(-1);
  const LOOP = 28;
  const { t } = useLoopClock(LOOP, jumpRef);
  const graphics: DocGraphic[] = useMemo(() => {
    const own: any[] = Array.isArray(doc?.docGraphics) ? doc.docGraphics : [];
    const date = own.find((g) => g?.kind === 'date_card');
    const name = own.find((g) => g?.kind === 'name_tag');
    const quote = own.find((g) => g?.kind === 'quote_card');
    const place = String(doc?.historicalLocation || '').split(/[;(]/)[0].trim();
    return [
      {
        id: 'p-date',
        kind: 'date_card',
        startSec: 0.2,
        durationSec: 5.2,
        line1: String(date?.line1 || sampleYear(doc)),
        line2: String(date?.line2 || place || 'Lugar de la historia'),
        position: 'center',
      },
      {
        id: 'p-name',
        kind: 'name_tag',
        startSec: 5.6,
        durationSec: 5.2,
        name: String(name?.name || 'Nombre Apellido'),
        role: String(name?.role || 'Cargo, Lugar'),
        ...(name?.icon ? { icon: name.icon } : {}),
        target: { xPct: 30, yPct: 42 },
        targetAspect: '16:9',
      },
      {
        id: 'p-quote',
        kind: 'quote_card',
        startSec: 11,
        durationSec: 6,
        quote: String(quote?.quote || 'Nunca antes se había visto algo semejante en toda la costa.'),
        source: String(quote?.source || 'Testigo de la época'),
        plainSource: true,
        side: 'right',
      },
      {
        id: 'p-route',
        kind: 'route_map',
        startSec: 17.2,
        durationSec: 6,
        aspect: '16:9',
        points: [
          { xPct: 18, yPct: 68 },
          { xPct: 38, yPct: 52 },
          { xPct: 62, yPct: 44 },
          { xPct: 80, yPct: 30 },
        ],
        icon: 'ship',
        label: place || 'Destino',
      },
      { id: 'p-circle', kind: 'circle_mark', startSec: 23.4, durationSec: 4.3, aspect: '16:9', xPct: 30, yPct: 45, rPct: 10 },
      { id: 'p-stamp', kind: 'stamp', startSec: 24, durationSec: 3.7, text: 'CONFIRMADO', xPct: 66, yPct: 40 },
    ] as DocGraphic[];
  }, [doc?.id, doc?.docGraphics, doc?.historicalLocation, doc?.historicalTime]);
  const marks: Array<[string, number]> = [
    ['Fecha', 0],
    ['Nombre', 5.4],
    ['Cita', 10.8],
    ['Mapa', 17],
    ['Círculo y sello', 23.2],
  ];
  return (
    <div className="space-y-2">
      <div className="relative overflow-hidden rounded-xl border border-slate-800" style={{ width: W, height: H, background: SHOT_BG, maxWidth: '100%' }}>
        <div style={{ position: 'absolute', left: 0, top: 0, width: stageW, height: DOC_GRAPHICS_STAGE_HEIGHT, transform: `scale(${k})`, transformOrigin: '0 0' }}>
          <DocGraphicsLayer graphics={graphics} t={t} aspect="16:9" stageW={stageW} stageH={DOC_GRAPHICS_STAGE_HEIGHT} design={design} />
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {marks.map(([label, at]) => (
          <button
            key={label}
            type="button"
            className={`${btnCls} bg-slate-900 border-slate-700 text-slate-200 hover:bg-slate-800`}
            onClick={() => (jumpRef.current = at)}
          >
            ▶ {label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The 9:16 frame of the previews (CSS pixels) */
const FW = 270;
const FH = 480;
const CAPTION_EM_OF_H = 17 / 551;
const CAPTION_Y_PCT = 80;

function ClipsPreview({ doc, design }: { doc: any; design: DocGraphicsDesign }) {
  const style = useMemo(() => viralStyleFromDocDesign(design), [design]);
  const titleFont = viralFontById(style.titleFont);
  const capFont = viralFontById(style.captionFont);
  useViralFontTick(titleFont);
  useViralFontTick(capFont);
  const LOOP = 14;
  const jumpRef = useRef(-1);
  const { t, getT } = useLoopClock(LOOP, jumpRef);
  const bigLines = useMemo(() => splitViralTitleLines(cleanTitle(doc), titleFont.widthFactor), [doc?.id, doc?.title, titleFont.id]);
  const smallLines = useMemo(() => buildViralSmallTitleLines(bigLines, titleFont.widthFactor), [bigLines.join('|'), titleFont.id]);
  const timeline = useMemo(
    () => computeViralTitleTimeline(LOOP, { hasTitle: true, showNotice: false, shrink: viralTitleShrinkSpec(style.titleShrink) }),
    [style.titleShrink]
  );
  const topPx = (FH * 13.5) / 100;
  // Captions: two words a line, a word every 0.34 s
  const words = useMemo(() => sampleWords(doc, 24), [doc?.id, doc?.voiceoverScript]);
  const step = 0.34;
  const wi = Math.min(words.length - 1, Math.floor(t / step));
  const chunkStart = wi - (wi % 2);
  const chunk = words.slice(chunkStart, chunkStart + 2).map((w, i) => ({ word: w, start: (chunkStart + i) * step }));
  const graphics: DocGraphic[] = useMemo(
    () => [
      {
        id: 'c-date',
        kind: 'date_card',
        startSec: 8.8,
        durationSec: 4.6,
        line1: sampleYear(doc),
        line2: String(doc?.historicalLocation || 'Lugar').split(/[;(,]/)[0].trim(),
        position: 'center',
      } as DocGraphic,
    ],
    [doc?.id, doc?.historicalLocation, doc?.historicalTime]
  );
  const gk = FH / DOC_GRAPHICS_STAGE_HEIGHT;
  return (
    <div className="relative overflow-hidden rounded-xl border border-slate-800 shrink-0" style={{ width: FW, height: FH, background: SHOT_BG }}>
      <div style={{ position: 'absolute', left: 0, top: 0, width: stageWidthFor('9:16'), height: DOC_GRAPHICS_STAGE_HEIGHT, transform: `scale(${gk})`, transformOrigin: '0 0' }}>
        <DocGraphicsLayer graphics={graphics} t={t} aspect="9:16" stageW={stageWidthFor('9:16')} stageH={DOC_GRAPHICS_STAGE_HEIGHT} design={design} />
      </div>
      <ViralTitleStage
        bigLines={bigLines}
        smallLines={smallLines}
        frameW={FW}
        frameH={FH}
        bigTopPx={topPx}
        smallTopPx={topPx}
        docStyle={style}
        timeline={timeline}
        clipSec={t}
        playing
        getClipSec={getT}
      />
      <div className="absolute inset-x-2 flex justify-center pointer-events-none" style={{ top: `${CAPTION_Y_PCT}%`, transform: 'translateY(-100%)' }}>
        <ViralCaptionLine
          chunk={chunk}
          activeIdx={wi - chunkStart}
          style={style}
          font={capFont}
          emBasePx={CAPTION_EM_OF_H * FH}
          fontSizeScale={design.formats.clips.captionScale}
        />
      </div>
    </div>
  );
}

function TrailerPreview({ doc, design }: { doc: any; design: DocGraphicsDesign }) {
  const style = useMemo(() => viralStyleFromDocDesign(design), [design]);
  const look = trailerTextLookFor(design)!;
  const posterFont = look.font;
  const capFont = viralFontById(style.captionFont);
  useViralFontTick(posterFont);
  useViralFontTick(capFont);
  const LOOP = 12;
  const jumpRef = useRef(-1);
  const { t, getT } = useLoopClock(LOOP, jumpRef);
  // Pieces: black card 0–1.8 s, the year 1.8–4.2, one-word captions 4.2–8, the end title 8–12
  const cardText = useMemo(() => {
    const raw = 'LO QUE NADIE CONTÓ';
    return posterFont.titleCase === 'capitalized' ? applyViralTitleCaseToLine(raw, 'capitalized', true) : raw;
  }, [posterFont.titleCase]);
  // (the timeline's years are bare years)
  const year = (sampleYear(doc).match(/\b(1\d{3}|20\d{2})\b/) || [])[1] || sampleYear(doc).slice(0, 8);
  const words = useMemo(() => sampleWords(doc, 12), [doc?.id, doc?.voiceoverScript]);
  const oneWord = design.formats.trailer.oneWord;
  const k = FH / 2560;
  const metrics = viralFontMetrics(posterFont);
  const cssPxForAss = (fsAss: number) => (fsAss * posterFont.capAss * k) / Math.max(0.2, metrics.capEm);
  const titleLines = useMemo(() => splitViralTitleLines(cleanTitle(doc), posterFont.widthFactor), [doc?.id, doc?.title, posterFont.id]);

  let piece: React.ReactNode = null;
  if (t < 1.8) {
    const durMs = 1800 - 50;
    const st = trailerCardState(trailerCardMotion(look.cardAnim), t * 1000 - 30, durMs);
    const leagueSize = trailerCardLeagueSize(cardText, 1440, 2560, posterFont.widthFactor, look.cardScale);
    const fsAss = trailerFontSizeFor(posterFont, leagueSize);
    piece = (
      <div className="absolute inset-0 bg-black overflow-hidden">
        <div
          style={{
            position: 'absolute',
            left: '50%',
            top: '47%',
            whiteSpace: 'nowrap',
            color: look.cardHex,
            fontFamily: viralFontCssFamily(posterFont),
            fontWeight: viralFontCssWeight(posterFont),
            fontSize: `${cssPxForAss(fsAss).toFixed(1)}px`,
            letterSpacing: `${(fsAss * 0.07 * k).toFixed(2)}px`,
            opacity: st.opacity,
            filter: st.blurEm > 0 ? `blur(${(fsAss * st.blurEm * k).toFixed(2)}px)` : undefined,
            transform: `translate(-50%,-50%) translate(${(st.dxFrac * FW).toFixed(1)}px,${(st.dyFrac * FW).toFixed(1)}px) scale(${st.scale.toFixed(3)},${(st.scale * st.scaleY).toFixed(3)})`,
            clipPath: st.reveal < 1 ? `inset(0 ${((1 - st.reveal) * 100).toFixed(1)}% 0 0)` : undefined,
          }}
        >
          {cardText}
        </div>
      </div>
    );
  } else if (t < 4.2) {
    const ms = (t - 1.8) * 1000;
    const big = 2560 * 0.16;
    const fsAss = trailerFontSizeFor(posterFont, big);
    const pop = Math.min(1, ms / 260);
    piece = (
      <div className="absolute inset-0" style={{ background: SHOT_BG }}>
        <div
          style={{
            position: 'absolute',
            left: '50%',
            top: '44%',
            color: look.yearHex,
            fontFamily: viralFontCssFamily(posterFont),
            fontWeight: viralFontCssWeight(posterFont),
            fontSize: `${cssPxForAss(fsAss).toFixed(1)}px`,
            WebkitTextStroke: `${(8 * k).toFixed(2)}px rgba(0,0,0,0.65)`,
            paintOrder: 'stroke fill',
            opacity: Math.min(1, ms / 140),
            transform: `translate(-50%,-50%) scale(${(0.92 + 0.08 * pop).toFixed(3)})`,
          }}
        >
          {year}
        </div>
      </div>
    );
  } else if (t < 8) {
    const step = 0.32;
    const wi = Math.min(words.length - 1, Math.floor((t - 4.2) / step));
    const per = oneWord ? 1 : 2;
    const cs = wi - (wi % per);
    const chunk = words.slice(cs, cs + per).map((w, i) => ({ word: w, start: (cs + i) * step }));
    piece = (
      <div className="absolute inset-0" style={{ background: SHOT_BG }}>
        <div className="absolute inset-x-2 flex justify-center pointer-events-none" style={{ top: `${CAPTION_Y_PCT}%`, transform: 'translateY(-100%)' }}>
          <ViralCaptionLine
            chunk={chunk}
            activeIdx={wi - cs}
            style={style}
            font={capFont}
            emBasePx={CAPTION_EM_OF_H * FH}
            fontSizeScale={design.formats.trailer.captionScale}
          />
        </div>
      </div>
    );
  } else {
    piece = (
      <div className="absolute inset-0" style={{ background: SHOT_BG }}>
        <div className="absolute inset-0" style={{ background: 'rgba(0,0,0,0.42)' }} />
        <ViralTitleStage
          bigLines={titleLines}
          smallLines={titleLines}
          frameW={FW}
          frameH={FH}
          bigTopPx={FH * 0.4}
          smallTopPx={FH * 0.4}
          docStyle={style}
          timeline={{ big: { startSec: 0, endSec: 4 }, small: null, morph: null }}
          clipSec={Math.max(0, t - 8)}
          playing
          getClipSec={() => Math.max(0, getT() - 8)}
        />
      </div>
    );
  }
  const marks: Array<[string, number]> = [
    ['Tarjeta negra', 0],
    ['Año', 1.8],
    ['Subtítulos', 4.2],
    ['Título final', 8],
  ];
  return (
    <div className="space-y-2">
      <div className="relative overflow-hidden rounded-xl border border-slate-800 shrink-0" style={{ width: FW, height: FH, background: '#000' }}>
        {piece}
      </div>
      <div className="flex flex-wrap gap-1.5" style={{ maxWidth: FW + 120 }}>
        {marks.map(([label, at]) => (
          <button key={label} type="button" className={`${btnCls} bg-slate-900 border-slate-700 text-slate-200 hover:bg-slate-800`} onClick={() => (jumpRef.current = at)}>
            ▶ {label}
          </button>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------------------------------

function Select<T extends string | number>({
  label,
  value,
  options,
  onChange,
  disabled,
  hint,
}: {
  label: string;
  value: T;
  options: Array<{ id: T; label: string }>;
  onChange: (v: T) => void;
  disabled?: boolean;
  hint?: string;
}) {
  return (
    <label className="flex flex-col gap-1" title={hint}>
      <span className="text-[11px] text-slate-400 font-semibold">{label}</span>
      <select
        className={selCls}
        value={String(value)}
        disabled={disabled}
        onChange={(e) => {
          const hit = options.find((o) => String(o.id) === e.target.value);
          if (hit) onChange(hit.id);
        }}
      >
        {options.map((o) => (
          <option key={String(o.id)} value={String(o.id)}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function SharedControls({ design, set, disabled }: { design: DocGraphicsDesign; set: (p: Partial<DocGraphicsDesign>) => void; disabled: boolean }) {
  return (
    <div className="space-y-3 bg-slate-950/60 border border-slate-800 rounded-xl p-3">
      <div className="text-[11px] text-sky-200/90 leading-snug">
        Letras y colores: <b>los mismos en 16:9, Viral Clips y tráileres</b>. Cambiarlos aquí los cambia en las tres partes.
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <Select
          label="Letra de póster (fechas, sellos, título, tarjetas, años)"
          value={design.posterFont}
          disabled={disabled}
          options={docGraphicsFontsFor('poster').map((f) => ({ id: f.id, label: f.label }))}
          onChange={(v) => set({ posterFont: v })}
        />
        <Select
          label="Letra de texto (lugares, citas, nombres y subtítulos)"
          value={design.textFont}
          disabled={disabled}
          options={docGraphicsFontsFor('text').map((f) => ({ id: f.id, label: f.label }))}
          onChange={(v) => set({ textFont: v, nameFont: v })}
        />
      </div>
      <label className="flex flex-col gap-1">
        <span className="text-[11px] text-slate-400 font-semibold">Paleta lista</span>
        <select
          className={selCls}
          value=""
          disabled={disabled}
          onChange={(e) => {
            const p = DOC_GRAPHICS_PALETTES.find((x) => x.id === e.target.value);
            if (p) set({ accent: p.accent, paper: p.paper, tape: p.tape, mark: p.mark, highlight: p.highlight });
          }}
        >
          <option value="">Elegir…</option>
          {DOC_GRAPHICS_PALETTES.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      <div className="grid grid-cols-5 gap-2">
        {COLOR_FIELDS.map((f) => (
          <label key={f.key} className="flex flex-col items-center gap-1" title={f.hint}>
            <input
              type="color"
              className="w-10 h-8 bg-transparent border border-slate-700 rounded cursor-pointer disabled:opacity-50"
              value={design[f.key].toLowerCase()}
              disabled={disabled}
              onChange={(e) => set({ [f.key]: e.target.value } as Partial<DocGraphicsDesign>)}
            />
            <span className="text-[10px] text-slate-300 font-semibold text-center leading-tight">{f.label}</span>
            <span className="text-[9px] text-slate-500 font-mono">{design[f.key]}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

function LookControls({ design, setLook, disabled }: { design: DocGraphicsDesign; setLook: (p: Partial<DocDesignLook>) => void; disabled: boolean }) {
  const L = design.look;
  return (
    <div className="space-y-2 bg-slate-950/60 border border-slate-800 rounded-xl p-3">
      <div className="text-[11px] text-sky-200/90 leading-snug">
        Título y subtítulos: <b>iguales en Viral Clips y tráileres</b>.
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <Select label="Animación del título" value={L.titleAnimation} disabled={disabled} options={VIRAL_TITLE_ANIMS} onChange={(v) => setLook({ titleAnimation: v })} />
        <Select label="Paso a la línea pequeña" value={L.titleShrink} disabled={disabled} options={VIRAL_TITLE_SHRINKS} onChange={(v) => setLook({ titleShrink: v })} />
        <Select label="Textura del título" value={L.texture} disabled={disabled} options={VIRAL_TEXTURES} onChange={(v) => setLook({ texture: v })} />
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-slate-400 font-semibold">Cantidad de textura: {L.textureAmount}</span>
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={L.textureAmount}
            disabled={disabled}
            onChange={(e) => setLook({ textureAmount: Number(e.target.value) })}
          />
        </label>
        <Select label="Contorno del título" value={L.outline} disabled={disabled} options={VIRAL_OUTLINES} onChange={(v) => setLook({ outline: v })} />
        <Select label="Sombra del título" value={L.shadow} disabled={disabled} options={VIRAL_SHADOWS} onChange={(v) => setLook({ shadow: v })} />
        <Select label="Animación de los subtítulos" value={L.captionAnimation} disabled={disabled} options={VIRAL_CAPTION_ANIMS} onChange={(v) => setLook({ captionAnimation: v })} />
        <Select label="Borde de los subtítulos" value={L.captionEdge} disabled={disabled} options={VIRAL_CAPTION_EDGES} onChange={(v) => setLook({ captionEdge: v })} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------
// The stage
// ---------------------------------------------------------------------------------------------------

export default function DesignStage({ doc, documentaries, onSave, onAskGemini }: DesignStageProps) {
  const saved = useMemo(() => docGraphicsDesignOf(doc), [doc?.docGraphicsDesign]);
  const [draft, setDraft] = useState<{ docId: string; design: DocGraphicsDesign } | null>(null);
  const [part, setPart] = useState<Part>('wide');
  const timerRef = useRef<any>(null);
  const design: DocGraphicsDesign | null = draft && draft.docId === doc?.id ? draft.design : saved;
  useEffect(() => () => timerRef.current && clearTimeout(timerRef.current), []);
  // A newer copy of the documentary (another device, Gemini) replaces a draft that was already saved
  useEffect(() => {
    if (!timerRef.current) setDraft(null);
  }, [doc?.docGraphicsDesign]);

  const commit = (next: DocGraphicsDesign) => {
    const docId = String(doc?.id || '');
    if (!docId) return;
    setDraft({ docId, design: next });
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      onSave(savedDocDesign(next, 'hand'));
    }, 500);
  };
  const locked = Boolean(design?.locked);
  const set = (patch: Partial<DocGraphicsDesign>) => {
    if (!design || (locked && !('locked' in patch))) return;
    const next = normalizeDocGraphicsDesign({ ...design, ...patch, source: 'hand' });
    if (next) commit(next);
  };
  const setLook = (p: Partial<DocDesignLook>) => design && set({ look: { ...design.look, ...p } });
  const setMotion = (p: Partial<DocGraphicsMotion>) => design && set({ motion: { ...design.motion, ...p } });
  const setFormats = (p: { wide?: Partial<DocDesignFormats['wide']>; clips?: Partial<DocDesignFormats['clips']>; trailer?: Partial<DocDesignFormats['trailer']> }) =>
    design &&
    set({
      formats: {
        wide: { ...design.formats.wide, ...(p.wide || {}) },
        clips: { ...design.formats.clips, ...(p.clips || {}) },
        trailer: { ...design.formats.trailer, ...(p.trailer || {}) },
      },
    });

  const warnings = useMemo(() => docDesignColorWarnings(design), [design]);
  const repeatedWith = useMemo(() => {
    if (!design) return '';
    const sig = docGraphicsDesignSignature(design);
    const other = (documentaries || []).find(
      (d: any) => d && d.id !== doc?.id && usedDocGraphicsSignatures([d]).includes(sig) && normalizeDocGraphicsDesign(d.docGraphicsDesign)
    );
    return other ? String(other.title || '') : '';
  }, [design, documentaries, doc?.id]);

  if (!doc) return null;
  const partBtn = (id: Part, label: string) => (
    <button
      key={id}
      type="button"
      onClick={() => setPart(id)}
      className={`${btnCls} ${part === id ? 'bg-amber-500 text-slate-950 border-amber-300' : 'bg-slate-900 text-slate-200 border-slate-700 hover:bg-slate-800'}`}
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-4">
      <div className="bg-[#14120f] border border-amber-500/30 rounded-2xl p-5 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <h2 className="text-lg font-black text-amber-300">🎨 Etapa 12 · Diseño del documental</h2>
            <p className="text-xs text-slate-300 leading-snug max-w-3xl">
              Un solo diseño para todo el documental: el video 16:9, sus Viral Clips y sus tráileres. Letras, colores y animaciones salen
              de aquí; los subtítulos quemados del 16:9 (Cinzel) no cambian, y lo ya exportado no se rehace.
            </p>
          </div>
          {design && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={`${btnCls} bg-violet-600/80 hover:bg-violet-500 border-violet-400 text-white`}
                disabled={locked}
                onClick={onAskGemini}
                title={locked ? 'Quita el candado para pedir otro diseño' : 'Gemini elige un diseño completo nuevo en el chat del documental (sin repetir otro documental)'}
              >
                ✨ Pedir otro a Gemini
              </button>
              <button
                type="button"
                className={`${btnCls} ${locked ? 'bg-amber-500 text-slate-950 border-amber-300' : 'bg-slate-900 text-slate-200 border-slate-600 hover:bg-slate-800'}`}
                onClick={() => set({ locked: !locked })}
                title={locked ? 'Diseño fijado: nadie lo cambia (ni Gemini ni a mano). Pulsa para quitar el candado.' : 'Fija el diseño entero'}
              >
                {locked ? '🔒 Candado puesto' : '🔓 Poner candado'}
              </button>
            </div>
          )}
        </div>

        {!design ? (
          <div className="space-y-3 bg-slate-950/60 border border-slate-800 rounded-xl p-4">
            <p className="text-sm text-slate-200">
              Este documental todavía no tiene diseño: su 16:9 usa los gráficos clásicos y sus clips las letras blancas sencillas.
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={`${btnCls} bg-violet-600/80 hover:bg-violet-500 border-violet-400 text-white`} onClick={onAskGemini}>
                ✨ Pedir diseño a Gemini
              </button>
              <button
                type="button"
                className={`${btnCls} bg-slate-900 text-slate-200 border-slate-600 hover:bg-slate-800`}
                onClick={() => commit({ ...CLASSIC_DOC_GRAPHICS_DESIGN, source: 'hand' })}
              >
                ✍️ Empezar a mano (desde el aspecto clásico)
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
              <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700">
                {design.source === 'gemini' ? 'Elegido por Gemini' : 'Ajustado a mano'}
              </span>
              <span>
                {docGraphicsFontById(design.posterFont)?.label} · {docGraphicsFontById(design.textFont)?.label}
              </span>
              <span className="flex gap-0.5">
                {COLOR_FIELDS.map((f) => (
                  <span key={f.key} className="w-3.5 h-3.5 rounded-sm border border-black/40" style={{ background: design[f.key] }} title={f.label} />
                ))}
              </span>
              {locked && <span className="text-amber-300 font-bold">🔒 Fijado: nada cambia hasta quitar el candado</span>}
            </div>
            {design.reason && <p className="text-xs text-amber-100/80 italic">«{design.reason}»</p>}
            {warnings.length > 0 && (
              <div className="space-y-1 bg-amber-500/10 border border-amber-500/40 rounded-lg p-2">
                {warnings.map((w) => (
                  <div key={w} className="text-[11px] text-amber-200">
                    ⚠️ {w}
                  </div>
                ))}
              </div>
            )}
            {repeatedWith && (
              <div className="text-[11px] text-amber-300">⚠️ «{repeatedWith}» ya tiene esta misma combinación completa. Cambia algún elemento.</div>
            )}
            <div className="flex flex-wrap gap-2 pt-1">
              {partBtn('wide', '🖥️ 16:9')}
              {partBtn('clips', '📱 Viral Clips')}
              {partBtn('trailer', '🎬 Tráileres')}
            </div>
          </>
        )}
      </div>

      {design && (
        <div className="bg-[#14120f] border border-slate-800 rounded-2xl p-5">
          <div className="flex flex-col xl:flex-row gap-5">
            <div className="shrink-0">
              {part === 'wide' && <WidePreview doc={doc} design={design} />}
              {part === 'clips' && <ClipsPreview doc={doc} design={design} />}
              {part === 'trailer' && <TrailerPreview doc={doc} design={design} />}
              <p className="text-[10px] text-slate-500 mt-2 max-w-[560px]">
                Vista previa en movimiento con textos de ejemplo de este documental. Se dibuja igual que el video exportado.
              </p>
            </div>
            <div className="flex-1 min-w-0 space-y-3">
              <SharedControls design={design} set={set} disabled={locked} />
              {part === 'wide' && (
                <div className="space-y-2 bg-slate-950/60 border border-slate-800 rounded-xl p-3">
                  <div className="text-[11px] text-sky-200/90">Animaciones de los gráficos (también dentro de los Viral Clips).</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <Select label="Nombres, fechas y tesis" value={design.motion.text} disabled={locked} options={DOC_GRAPHICS_MOTION_OPTIONS.text} onChange={(v) => setMotion({ text: v })} />
                    <Select label="Trazos (círculos, tachones, subrayados)" value={design.motion.marks} disabled={locked} options={DOC_GRAPHICS_MOTION_OPTIONS.marks} onChange={(v) => setMotion({ marks: v })} />
                    <Select label="Sellos" value={design.motion.stamp} disabled={locked} options={DOC_GRAPHICS_MOTION_OPTIONS.stamp} onChange={(v) => setMotion({ stamp: v })} />
                    <Select label="Entrada y salida de cada gráfico" value={design.motion.fade} disabled={locked} options={DOC_GRAPHICS_MOTION_OPTIONS.fade} onChange={(v) => setMotion({ fade: v })} />
                    <Select label="Ruta del mapa" value={design.motion.route} disabled={locked} options={DOC_GRAPHICS_MOTION_OPTIONS.route} onChange={(v) => setMotion({ route: v })} />
                    <Select
                      label="Tamaño de las etiquetas de nombre (solo 16:9)"
                      value={design.formats.wide.nameTagScale}
                      disabled={locked}
                      options={NAME_TAG_SIZES.map((v) => ({ id: v, label: v === 1 ? 'Normal (100%)' : pct(v) }))}
                      onChange={(v) => setFormats({ wide: { nameTagScale: v } })}
                    />
                  </div>
                </div>
              )}
              {part === 'clips' && (
                <>
                  <LookControls design={design} setLook={setLook} disabled={locked} />
                  <div className="space-y-2 bg-slate-950/60 border border-slate-800 rounded-xl p-3">
                    <div className="text-[11px] text-sky-200/90">Solo Viral Clips.</div>
                    <Select
                      label="Tamaño de los subtítulos"
                      value={design.formats.clips.captionScale}
                      disabled={locked}
                      options={VIRAL_CAPTION_SIZES.map((o) => ({ id: o.value, label: o.label }))}
                      onChange={(v) => setFormats({ clips: { captionScale: v } })}
                    />
                  </div>
                </>
              )}
              {part === 'trailer' && (
                <>
                  <LookControls design={design} setLook={setLook} disabled={locked} />
                  <div className="space-y-2 bg-slate-950/60 border border-slate-800 rounded-xl p-3">
                    <div className="text-[11px] text-sky-200/90">
                      Solo tráileres. Las tarjetas negras usan la letra de póster en «Papel» y entran con la animación del título; los años, en «Destacado».
                    </div>
                    <label className="flex items-center gap-2 text-xs text-slate-200">
                      <input
                        type="checkbox"
                        checked={design.formats.trailer.oneWord}
                        disabled={locked}
                        onChange={(e) => setFormats({ trailer: { oneWord: e.target.checked } })}
                      />
                      Una palabra por subtítulo (si no, dos)
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <Select
                        label="Tamaño de los subtítulos"
                        value={design.formats.trailer.captionScale}
                        disabled={locked}
                        options={VIRAL_CAPTION_SIZES.map((o) => ({ id: o.value, label: o.label }))}
                        onChange={(v) => setFormats({ trailer: { captionScale: v } })}
                      />
                      <Select
                        label="Tamaño de las tarjetas negras"
                        value={design.formats.trailer.cardScale}
                        disabled={locked}
                        options={CARD_SIZES.map((v) => ({ id: v, label: v === 1 ? 'Normal (100%)' : pct(v) }))}
                        onChange={(v) => setFormats({ trailer: { cardScale: v } })}
                      />
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
