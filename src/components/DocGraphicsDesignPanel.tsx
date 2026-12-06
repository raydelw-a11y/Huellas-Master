import React from 'react';
import {
  CLASSIC_DOC_GRAPHICS_DESIGN,
  DOC_GRAPHICS_COLOR_FIELDS,
  DOC_GRAPHICS_PALETTES,
  docGraphicsDesignSignature,
  docGraphicsFontsFor,
  normalizeDocGraphicsDesign,
  type DocGraphicsDesign,
  type DocGraphicsFontRole,
} from '../utils/docGraphicsDesign';

// "Diseño de este documental" in the editor's Gráficos tab: the documentary's own colours and fonts for all its
// graphics (Gemini chooses them in Etapa 6; everything can be changed here). Shapes and animations do not change.

const FONT_FIELDS: Array<{ role: DocGraphicsFontRole; key: 'posterFont' | 'textFont' | 'nameFont'; label: string }> = [
  { role: 'poster', key: 'posterFont', label: 'Letras de fechas, tesis y sellos' },
  { role: 'text', key: 'textFont', label: 'Letras de lugares y citas' },
  { role: 'name', key: 'nameFont', label: 'Letras de las etiquetas de nombre' },
];

const selCls =
  'w-full bg-slate-900 border border-slate-700 rounded px-1.5 py-1 text-[10px] text-slate-200 focus:outline-none focus:border-amber-500';
const btnCls =
  'px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-600 text-[10px] font-bold text-slate-200 cursor-pointer disabled:opacity-40';

export default function DocGraphicsDesignPanel({
  design,
  onChange,
  usedByOthers = [],
  onAskGemini,
}: {
  design: DocGraphicsDesign | null;
  onChange: (next: DocGraphicsDesign | null) => void;
  /** Combinations other documentaries already have (the classic look counts for those without a design) */
  usedByOthers?: string[];
  /** Asks Gemini Web for this documentary's design (free, through the extension) */
  onAskGemini?: () => void;
}) {
  const current = design || CLASSIC_DOC_GRAPHICS_DESIGN;
  const set = (patch: Partial<DocGraphicsDesign>) => {
    const next = normalizeDocGraphicsDesign({ ...current, ...patch, reason: undefined, source: 'hand' });
    if (next) onChange(next);
  };
  const repeated = Boolean(design) && usedByOthers.includes(docGraphicsDesignSignature(design));
  return (
    <details className="bg-slate-950/70 border border-slate-800 rounded-lg px-2 py-1.5 text-[10px] text-slate-300" open={Boolean(design)}>
      <summary className="cursor-pointer select-none flex items-center gap-2 font-bold text-slate-200">
        <span>🎨 Diseño de este documental</span>
        <span className="flex gap-0.5 ml-auto">
          {DOC_GRAPHICS_COLOR_FIELDS.map((f) => (
            <span key={f.key} className="w-3 h-3 rounded-sm border border-black/40" style={{ background: current[f.key] }} title={f.label} />
          ))}
        </span>
      </summary>
      <div className="flex flex-col gap-2 pt-2">
        {!design ? (
          <div className="text-slate-400 leading-snug">
            Aspecto original (el mismo de siempre). Elige una paleta o cambia una letra para darle a este documental su propio diseño.
          </div>
        ) : (
          design.reason && <div className="text-slate-400 italic leading-snug">«{design.reason}»</div>
        )}
        <div className="text-sky-200/80 leading-snug">
          Un solo diseño por documental: estos colores y letras visten también el título de sus Viral Clips y las palabras
          del gancho (el año y la palabra final).
        </div>
        {onAskGemini && (
          <button
            type="button"
            className={btnCls}
            onClick={onAskGemini}
            title="Gemini Web elige colores y letras según la época, el lugar y el tema del documental (sin repetir otro documental)"
          >
            ✨ Pedir diseño a Gemini
          </button>
        )}
        <label className="flex flex-col gap-0.5">
          <span className="text-slate-400">Paleta lista</span>
          <select
            className={selCls}
            value=""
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
        <div className="grid grid-cols-5 gap-1">
          {DOC_GRAPHICS_COLOR_FIELDS.map((f) => (
            <label key={f.key} className="flex flex-col items-center gap-0.5" title={f.hint}>
              <input
                type="color"
                className="w-8 h-6 bg-transparent border border-slate-700 rounded cursor-pointer"
                value={current[f.key].toLowerCase()}
                onChange={(e) => set({ [f.key]: e.target.value } as Partial<DocGraphicsDesign>)}
              />
              <span className="text-[9px] text-slate-400 text-center leading-tight">{f.label}</span>
            </label>
          ))}
        </div>
        {FONT_FIELDS.map((f) => (
          <label key={f.key} className="flex flex-col gap-0.5">
            <span className="text-slate-400">{f.label}</span>
            <select className={selCls} value={current[f.key]} onChange={(e) => set({ [f.key]: e.target.value } as Partial<DocGraphicsDesign>)}>
              {docGraphicsFontsFor(f.role).map((font) => (
                <option key={font.id} value={font.id}>
                  {font.label}
                </option>
              ))}
            </select>
          </label>
        ))}
        {repeated && <div className="text-amber-300 leading-snug">⚠️ Otro documental ya tiene esta misma combinación de colores y letras.</div>}
        {design && (
          <button type="button" className={btnCls} onClick={() => onChange(null)} title="Vuelve a los colores y letras de siempre">
            ↩︎ Volver al aspecto original
          </button>
        )}
      </div>
    </details>
  );
}
