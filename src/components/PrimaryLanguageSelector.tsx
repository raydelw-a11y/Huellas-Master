import React from 'react';
import {
  PRIMARY_LANGUAGE_LABEL,
  docPrimaryLanguage,
  isNewEraDoc,
  isPrimaryLanguageLocked,
  type DocPrimaryLanguage,
} from '../utils/docLanguage';

// Etapa 1 · panel 0: language the documentary is researched, written and narrated in.
export default function PrimaryLanguageSelector({
  doc,
  onChange,
}: {
  doc: { primaryLanguage?: string | null; primaryLanguageLocked?: boolean | null };
  onChange: (lang: DocPrimaryLanguage) => void;
}) {
  const lang = docPrimaryLanguage(doc);
  const newEra = isNewEraDoc(doc);
  const locked = isPrimaryLanguageLocked(doc);
  const options: { value: DocPrimaryLanguage; flag: string }[] = [
    { value: 'es', flag: '🇪🇸' },
    { value: 'en', flag: '🇺🇸' },
  ];

  return (
    <div className="bg-sky-950/20 border border-sky-500/30 rounded-xl p-3 space-y-2 min-w-0">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <span className="text-xs font-black text-sky-200">🌐 Idioma principal del documental</span>
        <div className="flex items-center gap-1.5" role="radiogroup" aria-label="Idioma principal del documental">
          {options.map((o) => {
            const active = lang === o.value;
            return (
              <button
                key={o.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={locked}
                onClick={() => !locked && !active && onChange(o.value)}
                className={`px-3 py-1.5 rounded-lg text-xs font-black transition ${
                  active
                    ? 'bg-sky-400 text-slate-950 shadow shadow-sky-500/30'
                    : 'bg-slate-900 border border-slate-700 text-slate-300 hover:border-sky-500/60'
                } ${locked ? 'cursor-not-allowed' : 'cursor-pointer'} ${locked && !active ? 'opacity-40' : ''}`}
              >
                {o.flag} {PRIMARY_LANGUAGE_LABEL[o.value]}
              </button>
            );
          })}
        </div>
      </div>
      <p className="text-[11px] text-slate-300 leading-relaxed">
        {!newEra ? (
          <>
            🔒 Documental anterior al selector: se queda en <strong>español</strong> y con los gráficos de siempre.
          </>
        ) : locked ? (
          <>
            🔒 Idioma fijado al enviar la Etapa 1 a Gemini, para no mezclar idiomas en el proceso. «Limpiar Etapa 1»
            lo desbloquea.
          </>
        ) : lang === 'en' ? (
          <>
            Gemini escribirá la investigación, el guion, el título, la descripción y la miniatura{' '}
            <strong>directamente en inglés</strong>, y la voz principal será en inglés. La pista en español se crea
            en la Etapa 11. Se fija al lanzar el Paso 1.
          </>
        ) : (
          <>
            Todo en español, como siempre; YouTube dobla al inglés por su cuenta. Se fija al lanzar el Paso 1.
          </>
        )}
      </p>
      {newEra && (
        <p className="text-[10px] text-slate-400 leading-relaxed">
          En los documentales nuevos los gráficos y la miniatura sirven para cualquier idioma: cifras, años, nombres
          propios, siglas e iconos, sin palabras comunes. Las citas se muestran en el idioma original del documento.
        </p>
      )}
    </div>
  );
}
