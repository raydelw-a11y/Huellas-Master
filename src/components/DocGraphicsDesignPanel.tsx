import React from 'react';
import {
  CLASSIC_DOC_GRAPHICS_DESIGN,
  DOC_GRAPHICS_COLOR_FIELDS,
  DOC_GRAPHICS_FONTS,
  type DocGraphicsDesign,
} from '../utils/docGraphicsDesign';

// "Diseño de este documental" in the editor's Gráficos tab: shows the documentary's one design and leads to the
// Etapa 12 «Diseño», where it is chosen (12/13/2026; it used to be chosen here, for the graphics only).

const btnCls =
  'px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-600 text-[10px] font-bold text-slate-200 cursor-pointer disabled:opacity-40';

export default function DocGraphicsDesignPanel({
  design,
}: {
  design: DocGraphicsDesign | null;
  /** (no longer used: the design is chosen in the Etapa 12, 12/13/2026) */
  onChange?: (next: DocGraphicsDesign | null) => void;
  usedByOthers?: string[];
  onAskGemini?: () => void;
}) {
  const current = design || CLASSIC_DOC_GRAPHICS_DESIGN;
  const font = (id: string) => DOC_GRAPHICS_FONTS.find((f) => f.id === id)?.label || id;
  // Shown here, chosen in the Etapa 12 «Diseño» (one design for the 16:9 video, the Viral Clips and the trailers)
  return (
    <div className="bg-slate-950/70 border border-slate-800 rounded-lg px-2 py-1.5 text-[10px] text-slate-300 space-y-1.5">
      <div className="flex items-center gap-2 font-bold text-slate-200">
        <span>🎨 Diseño de este documental</span>
        <span className="flex gap-0.5 ml-auto">
          {DOC_GRAPHICS_COLOR_FIELDS.map((f) => (
            <span key={f.key} className="w-3 h-3 rounded-sm border border-black/40" style={{ background: current[f.key] }} title={f.label} />
          ))}
        </span>
      </div>
      <div className="text-slate-400 leading-snug">
        {design
          ? `${font(design.posterFont)} · ${font(design.textFont)}${design.locked ? ' · 🔒 fijado' : ''}`
          : 'Sin diseño: los gráficos salen con el aspecto clásico.'}
      </div>
      {design?.reason && <div className="text-slate-400 italic leading-snug">«{design.reason}»</div>}
      <div className="text-sky-200/80 leading-snug">
        Un solo diseño para el 16:9, los Viral Clips y los tráileres: letras, colores y animaciones se eligen en la Etapa 12.
      </div>
      <button
        type="button"
        className={btnCls}
        onClick={() => window.dispatchEvent(new CustomEvent('huellas-open-design-stage', { detail: {} }))}
      >
        🎨 Abrir la Etapa 12 · Diseño
      </button>
    </div>
  );
}
