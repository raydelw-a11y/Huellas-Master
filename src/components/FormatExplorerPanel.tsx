import React, { useCallback, useEffect, useState } from 'react';
import { Compass, Dices, Bookmark, Copy, Plus, Save, CheckCircle2, AlertCircle, Trash2 } from 'lucide-react';

export interface FormatPiecesUI {
  opening: string;
  pacing: string;
  visualStyle: string;
  voice: string;
  music: string;
  sfx: string;
  typography: string;
  transitions: string;
  ending: string;
}

export interface NetworkResearchUI {
  network: string;
  checked: boolean;
  observed: string;
  notSeenReason: string;
  sourceNote: string;
}

export interface FormatProposalUI {
  id: string;
  formatName: string;
  topic: string;
  durationSec: number;
  ideaOrigin: string;
  factCheckNotes: string;
  pieces: FormatPiecesUI;
}

export interface FormatExperimentUI {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: 'draft' | 'researched' | 'drawn' | 'approved' | 'produced';
  aspectRatio: '9:16';
  language: 'en';
  minDurationSec: number;
  cloneOfFormatId?: string;
  savedFormatId?: string;
  research: NetworkResearchUI[];
  proposals: FormatProposalUI[];
  draw?: {
    drawnAt: number;
    seedHex: string;
    winnerProposalId: string;
    candidateIds: string[];
    excludedHistoryTopics: string[];
  };
  winner?: FormatProposalUI;
  factCheckStatus: 'pending' | 'verified';
  factCheckSources: string;
  missingPageCapabilities: string[];
}

export interface SavedFormatUI {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  sourceExperimentId?: string;
  aspectRatio: '9:16';
  language: 'en';
  durationSec: number;
  pieces: FormatPiecesUI;
  exampleTopic: string;
  exampleNote: string;
  resultsNote: string;
  timesUsed: number;
}

const PIECE_FIELDS: Array<{ key: keyof FormatPiecesUI; label: string; placeholder: string }> = [
  { key: 'opening', label: '1. Arranque', placeholder: 'Ej. Primer plano de un objeto histórico + sonido seco de reloj' },
  { key: 'pacing', label: '2. Ritmo y duración de escenas', placeholder: 'Ej. Cortes de 2–3 s al inicio, planos más largos al final' },
  { key: 'visualStyle', label: '3. Estilo y color', placeholder: 'Ej. Fotografía oscura con contraste cálido ámbar' },
  { key: 'voice', label: '4. Voz (inglés o sin voz)', placeholder: 'Ej. Sin voz (solo texto en pantalla) o narrador inglés pausado' },
  { key: 'music', label: '5. Músicas', placeholder: 'Ej. Sin música / 1 pista minimalista / 2 pistas con cambio en el giro' },
  { key: 'sfx', label: '6. Efectos de sonido (al azar)', placeholder: 'Ej. Papel doblado, golpe metálico, viento lejano' },
  { key: 'typography', label: '7. Letra y posición del texto', placeholder: 'Ej. Serif limpia centrada arriba, o estilo máquina de escribir' },
  { key: 'transitions', label: '8. Transiciones', placeholder: 'Ej. Corte limpio / barrido rápido / fundido a negro' },
  { key: 'ending', label: '9. Final', placeholder: 'Ej. Dato final sorprendente o pregunta abierta' },
];

const EMPTY_PIECES = (): FormatPiecesUI => ({
  opening: '',
  pacing: '',
  visualStyle: '',
  voice: '',
  music: '',
  sfx: '',
  typography: '',
  transitions: '',
  ending: '',
});

export const FormatExplorerPanel: React.FC<{
  api: (pathname: string) => string;
  notify?: (msg: string) => void;
}> = ({ api, notify }) => {
  const [subTab, setSubTab] = useState<'experiment' | 'formats'>('experiment');
  const [experiments, setExperiments] = useState<FormatExperimentUI[]>([]);
  const [formats, setFormats] = useState<SavedFormatUI[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dirty, setDirty] = useState(false);

  // Editable draft of the selected experiment
  const [draft, setDraft] = useState<FormatExperimentUI | null>(null);
  const [formatEdits, setFormatEdits] = useState<Record<string, { exampleNote: string; resultsNote: string }>>({});

  const toast = (m: string) => {
    if (notify) notify(m);
  };

  const loadState = useCallback(
    async (preferExpId?: string) => {
      setLoading(true);
      setError('');
      try {
        const resp = await fetch(api('/api/format-explorer/state'), { cache: 'no-store' });
        const data = await resp.json();
        if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo cargar Format Explorer.');
        const exps: FormatExperimentUI[] = Array.isArray(data.experiments) ? data.experiments : [];
        const fmts: SavedFormatUI[] = Array.isArray(data.formats) ? data.formats : [];
        setExperiments(exps);
        setFormats(fmts);
        const targetId = preferExpId || selectedId || exps[0]?.id || '';
        const found = exps.find((e) => e.id === targetId) || exps[0] || null;
        setSelectedId(found?.id || '');
        setDraft(found ? JSON.parse(JSON.stringify(found)) : null);
        setDirty(false);
      } catch (e: any) {
        setError(String(e?.message || 'Error al cargar Format Explorer.'));
      } finally {
        setLoading(false);
      }
    },
    [api, selectedId]
  );

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const selectExperiment = (exp: FormatExperimentUI) => {
    setSelectedId(exp.id);
    setDraft(JSON.parse(JSON.stringify(exp)));
    setDirty(false);
    setSubTab('experiment');
  };

  const createNewExperiment = async () => {
    setBusy(true);
    setError('');
    try {
      const resp = await fetch(api('/api/format-explorer/experiments'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo crear el experimento.');
      toast('Nuevo experimento creado (9:16 · >62 s · Inglés).');
      await loadState(data.experiment.id);
      setSubTab('experiment');
    } catch (e: any) {
      setError(String(e?.message || 'Error creando experimento.'));
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = async (): Promise<FormatExperimentUI | null> => {
    if (!draft) return null;
    setBusy(true);
    setError('');
    try {
      const resp = await fetch(api(`/api/format-explorer/experiments/${encodeURIComponent(draft.id)}`), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUpdatedAt: draft.updatedAt,
          status: draft.status,
          research: draft.research,
          proposals: draft.proposals,
          winner: draft.winner ?? null,
          factCheckStatus: draft.factCheckStatus,
          factCheckSources: draft.factCheckSources,
          missingPageCapabilities: draft.missingPageCapabilities,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo guardar.');
      const updated: FormatExperimentUI = data.experiment;
      setDraft(JSON.parse(JSON.stringify(updated)));
      setExperiments((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));
      setDirty(false);
      toast('Ficha del experimento guardada.');
      return updated;
    } catch (e: any) {
      setError(String(e?.message || 'Error al guardar la ficha.'));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const runDraw = async () => {
    if (!draft) return;
    let current = draft;
    if (dirty) {
      const saved = await saveDraft();
      if (!saved) return;
      current = saved;
    }
    setBusy(true);
    setError('');
    try {
      const resp = await fetch(api(`/api/format-explorer/experiments/${encodeURIComponent(current.id)}/draw`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo sortear.');
      const updated: FormatExperimentUI = data.experiment;
      setDraft(JSON.parse(JSON.stringify(updated)));
      setExperiments((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));
      setDirty(false);
      toast(`Sorteo al azar listo: ganó «${data.winner?.formatName}» (${data.winner?.topic}).`);
    } catch (e: any) {
      setError(String(e?.message || 'Error en el sorteo al azar.'));
    } finally {
      setBusy(false);
    }
  };

  const saveAsReusableFormat = async () => {
    if (!draft) return;
    let current = draft;
    if (dirty) {
      const saved = await saveDraft();
      if (!saved) return;
      current = saved;
    }
    setBusy(true);
    setError('');
    try {
      const resp = await fetch(api(`/api/format-explorer/experiments/${encodeURIComponent(current.id)}/save-format`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: current.winner?.formatName || '',
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo guardar el formato.');
      toast(`Formato «${data.format?.name}» guardado para reutilizar.`);
      await loadState(current.id);
    } catch (e: any) {
      setError(String(e?.message || 'Error al guardar formato.'));
    } finally {
      setBusy(false);
    }
  };

  const cloneSavedFormat = async (formatId: string) => {
    setBusy(true);
    setError('');
    try {
      const resp = await fetch(api(`/api/format-explorer/formats/${encodeURIComponent(formatId)}/clone`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo clonar el formato.');
      toast('Nuevo experimento listo con el mismo formato («Hacer otro igual»).');
      await loadState(data.experiment.id);
      setSubTab('experiment');
    } catch (e: any) {
      setError(String(e?.message || 'Error al clonar formato.'));
    } finally {
      setBusy(false);
    }
  };

  const saveFormatResultNotes = async (fmt: SavedFormatUI) => {
    const ed = formatEdits[fmt.id];
    if (!ed) return;
    setBusy(true);
    setError('');
    try {
      const resp = await fetch(api(`/api/format-explorer/formats/${encodeURIComponent(fmt.id)}/results`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ed),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudieron guardar los resultados.');
      setFormats((prev) => prev.map((f) => (f.id === fmt.id ? data.format : f)));
      toast(`Resultados de «${fmt.name}» guardados.`);
    } catch (e: any) {
      setError(String(e?.message || 'Error guardando resultados.'));
    } finally {
      setBusy(false);
    }
  };

  const addProposal = () => {
    if (!draft) return;
    const nextProp: FormatProposalUI = {
      id: `prop_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      formatName: '',
      topic: '',
      durationSec: 68,
      ideaOrigin: '',
      factCheckNotes: '',
      pieces: EMPTY_PIECES(),
    };
    setDraft({ ...draft, proposals: [...draft.proposals, nextProp] });
    setDirty(true);
  };

  const removeProposal = (propId: string) => {
    if (!draft) return;
    setDraft({ ...draft, proposals: draft.proposals.filter((p) => p.id !== propId) });
    setDirty(true);
  };

  return (
    <div className="space-y-4">
      {/* Header bar */}
      <div className="bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Compass className="w-5 h-5 text-amber-400" />
            <h2 className="text-base font-black text-amber-200">Format Explorer</h2>
            <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-300">
              9:16 · &gt;62 s · Inglés · Historia abierta
            </span>
          </div>
          <p className="text-xs text-slate-400">
            Estudio en 6 redes, propuestas al azar, ficha armada por 9 piezas y biblioteca de formatos reutilizables.
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            disabled={busy}
            onClick={createNewExperiment}
            className="px-3.5 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <Plus className="w-4 h-4" /> Nuevo experimento
          </button>
          <div className="flex bg-slate-950 border border-slate-800 rounded-xl p-1 gap-1">
            <button
              type="button"
              onClick={() => setSubTab('experiment')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${
                subTab === 'experiment' ? 'bg-amber-500/20 text-amber-200 border border-amber-500/40' : 'text-slate-400 hover:text-white'
              }`}
            >
              Ficha ({experiments.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('formats')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer flex items-center gap-1 ${
                subTab === 'formats' ? 'bg-amber-500/20 text-amber-200 border border-amber-500/40' : 'text-slate-400 hover:text-white'
              }`}
            >
              <Bookmark className="w-3.5 h-3.5" /> Formatos guardados ({formats.length})
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="bg-rose-950/50 border border-rose-500/40 rounded-xl p-3 text-xs text-rose-200 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="bg-[#14110d] border border-slate-800 rounded-2xl p-8 text-center text-xs text-slate-400">
          Cargando Format Explorer…
        </div>
      ) : subTab === 'formats' ? (
        /* SAVED FORMATS LIBRARY */
        <div className="space-y-3">
          {formats.length === 0 ? (
            <div className="bg-[#14110d] border border-slate-800 rounded-2xl p-8 text-center text-xs text-slate-400">
              Todavía no hay formatos guardados. Crea un experimento, sortea una ficha ganadora y pulsa «Guardar formato».
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {formats.map((fmt) => {
                const ed = formatEdits[fmt.id] || { exampleNote: fmt.exampleNote || '', resultsNote: fmt.resultsNote || '' };
                return (
                  <div key={fmt.id} className="bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-black text-amber-200">{fmt.name}</h3>
                        <div className="text-[11px] text-slate-400">
                          {fmt.aspectRatio} · {fmt.durationSec} s · Inglés · Usado {fmt.timesUsed} vez/veces
                          {fmt.exampleTopic ? ` · Ejemplo: ${fmt.exampleTopic}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => cloneSavedFormat(fmt.id)}
                        className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs flex items-center gap-1 cursor-pointer shrink-0"
                      >
                        <Copy className="w-3.5 h-3.5" /> Hacer otro igual
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
                      {PIECE_FIELDS.map(({ key, label }) =>
                        fmt.pieces[key] ? (
                          <div key={key} className="bg-slate-950/80 border border-slate-800 rounded-lg px-2.5 py-1.5">
                            <span className="text-amber-300/90 font-bold">{label}: </span>
                            <span className="text-slate-300">{fmt.pieces[key]}</span>
                          </div>
                        ) : null
                      )}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                      <input
                        type="text"
                        value={ed.exampleNote}
                        onChange={(e) => setFormatEdits((p) => ({ ...p, [fmt.id]: { ...ed, exampleNote: e.target.value } }))}
                        placeholder="Nota / enlace de ejemplo..."
                        className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-200"
                      />
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={ed.resultsNote}
                          onChange={(e) => setFormatEdits((p) => ({ ...p, [fmt.id]: { ...ed, resultsNote: e.target.value } }))}
                          placeholder="Resultados (vistas, retención...)"
                          className="flex-1 bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-200"
                        />
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => saveFormatResultNotes(fmt)}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-200 text-xs font-bold cursor-pointer"
                        >
                          <Save className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : !draft ? (
        <div className="bg-[#14110d] border border-slate-800 rounded-2xl p-10 text-center space-y-3">
          <div className="w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center mx-auto text-2xl">
            🧭
          </div>
          <h3 className="text-sm font-black text-amber-200">Empieza tu primer experimento de formato</h3>
          <p className="text-xs text-slate-400 max-w-lg mx-auto">
            Pulsa <strong className="text-amber-300">«Nuevo experimento»</strong> para registrar el estudio de las 6 redes,
            añadir propuestas históricas (&gt;62 s, 9:16, inglés), sortear al azar y guardar el formato por piezas.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Left column: Experiment history selector */}
          <div className="lg:col-span-3 bg-[#14110d] border border-slate-800 rounded-2xl p-3 space-y-2">
            <div className="text-xs font-black uppercase tracking-wider text-amber-300 px-1">Historial ({experiments.length})</div>
            <div className="space-y-1.5 max-h-[600px] overflow-y-auto">
              {experiments.map((exp) => (
                <button
                  key={exp.id}
                  type="button"
                  onClick={() => selectExperiment(exp)}
                  className={`w-full text-left px-3 py-2 rounded-xl border text-xs cursor-pointer transition ${
                    exp.id === draft.id
                      ? 'bg-amber-500/15 border-amber-500/50 text-amber-100'
                      : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-700'
                  }`}
                >
                  <div className="font-bold truncate">{exp.winner?.formatName || exp.proposals[0]?.formatName || 'Experimento sin título'}</div>
                  <div className="text-[11px] text-slate-400 truncate">
                    {exp.winner?.topic || 'Sin tema sorteado'} · {exp.status}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Right column: Research + Proposals + Draw + Modular 9-piece Ficha */}
          <div className="lg:col-span-9 space-y-4">
            {/* Action toolbar */}
            <div className="bg-[#14110d] border border-amber-500/25 rounded-2xl p-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs text-slate-300">
                <span className="font-black text-amber-200">Estado:</span>
                <select
                  value={draft.status}
                  onChange={(e) => {
                    setDraft({ ...draft, status: e.target.value as FormatExperimentUI['status'] });
                    setDirty(true);
                  }}
                  className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200"
                >
                  <option value="draft">Borrador</option>
                  <option value="researched">6 redes estudiadas</option>
                  <option value="drawn">Sorteado (ficha lista)</option>
                  <option value="approved">Aprobado por Raydel</option>
                  <option value="produced">Producido</option>
                </select>
                {dirty && <span className="text-[11px] text-amber-400 font-bold">● Cambios sin guardar</span>}
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  disabled={busy}
                  onClick={saveDraft}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-200 font-bold text-xs flex items-center gap-1 cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" /> Guardar
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={runDraw}
                  className="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black text-xs flex items-center gap-1 cursor-pointer"
                >
                  <Dices className="w-3.5 h-3.5" /> Sortear al azar
                </button>
                {draft.winner && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={saveAsReusableFormat}
                    className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs flex items-center gap-1 cursor-pointer"
                  >
                    <Bookmark className="w-3.5 h-3.5" /> Guardar formato
                  </button>
                )}
              </div>
            </div>

            {/* 1. Six-network research */}
            <div className="bg-[#14110d] border border-slate-800 rounded-2xl p-4 space-y-3">
              <div className="text-xs font-black uppercase tracking-wider text-amber-300">
                1. Estudio propio en las 6 redes (lo visto y lo que no se pudo ver)
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {draft.research.map((entry, idx) => (
                  <div key={entry.network} className="bg-slate-950/90 border border-slate-800 rounded-xl p-2.5 space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-black text-slate-100">{entry.network}</span>
                      <label className="flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={entry.checked}
                          onChange={(e) => {
                            const next = [...draft.research];
                            next[idx] = { ...entry, checked: e.target.checked };
                            setDraft({ ...draft, research: next });
                            setDirty(true);
                          }}
                        />
                        Revisada de verdad
                      </label>
                    </div>
                    <textarea
                      rows={2}
                      value={entry.observed}
                      onChange={(e) => {
                        const next = [...draft.research];
                        next[idx] = { ...entry, observed: e.target.value };
                        setDraft({ ...draft, research: next });
                        setDirty(true);
                      }}
                      placeholder={`Qué se vio en ${entry.network} (patrones, ganchos, ritmo)...`}
                      className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs text-slate-200"
                    />
                    {!entry.checked && (
                      <input
                        type="text"
                        value={entry.notSeenReason}
                        onChange={(e) => {
                          const next = [...draft.research];
                          next[idx] = { ...entry, notSeenReason: e.target.value };
                          setDraft({ ...draft, research: next });
                          setDirty(true);
                        }}
                        placeholder="Por qué no se pudo ver (no inventar)..."
                        className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-[11px] text-amber-200/90"
                      />
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* 2. Proposals for random draw */}
            <div className="bg-[#14110d] border border-slate-800 rounded-2xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="text-xs font-black uppercase tracking-wider text-amber-300">
                  2. Propuestas candidatas para sorteo al azar ({draft.proposals.length})
                </div>
                <button
                  type="button"
                  onClick={addProposal}
                  className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-200 text-xs font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" /> Añadir propuesta
                </button>
              </div>
              {draft.proposals.length === 0 ? (
                <p className="text-xs text-slate-400">Añade al menos 2 propuestas con tema histórico abierto y duración &gt;62 s para sortear.</p>
              ) : (
                <div className="space-y-2.5">
                  {draft.proposals.map((prop, idx) => {
                    const isWinner = draft.draw?.winnerProposalId === prop.id;
                    return (
                      <div
                        key={prop.id}
                        className={`rounded-xl border p-3 space-y-2 ${
                          isWinner ? 'bg-emerald-950/30 border-emerald-500/50' : 'bg-slate-950/80 border-slate-800'
                        }`}
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          {isWinner && (
                            <span className="text-[11px] font-black px-2 py-0.5 rounded-full bg-emerald-500 text-slate-950">
                              GANADORA
                            </span>
                          )}
                          <input
                            type="text"
                            value={prop.formatName}
                            onChange={(e) => {
                              const next = [...draft.proposals];
                              next[idx] = { ...prop, formatName: e.target.value };
                              setDraft({ ...draft, proposals: next });
                              setDirty(true);
                            }}
                            placeholder="Nombre del formato nuevo..."
                            className="flex-1 min-w-[160px] bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1 text-xs font-bold text-slate-100"
                          />
                          <input
                            type="text"
                            value={prop.topic}
                            onChange={(e) => {
                              const next = [...draft.proposals];
                              next[idx] = { ...prop, topic: e.target.value };
                              setDraft({ ...draft, proposals: next });
                              setDirty(true);
                            }}
                            placeholder="Tema histórico (inglés)..."
                            className="flex-1 min-w-[180px] bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1 text-xs text-slate-200"
                          />
                          <div className="flex items-center gap-1">
                            <input
                              type="number"
                              min={63}
                              value={prop.durationSec}
                              onChange={(e) => {
                                const next = [...draft.proposals];
                                next[idx] = { ...prop, durationSec: Math.max(63, Number(e.target.value) || 63) };
                                setDraft({ ...draft, proposals: next });
                                setDirty(true);
                              }}
                              className="w-16 bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs text-slate-200"
                            />
                            <span className="text-[11px] text-slate-400">s</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => removeProposal(prop.id)}
                            className="p-1 text-slate-500 hover:text-rose-400 cursor-pointer"
                            title="Quitar propuesta"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <input
                          type="text"
                          value={prop.ideaOrigin}
                          onChange={(e) => {
                            const next = [...draft.proposals];
                            next[idx] = { ...prop, ideaOrigin: e.target.value };
                            setDraft({ ...draft, proposals: next });
                            setDirty(true);
                          }}
                          placeholder="De dónde salió la idea (qué red/patrón inspiró el formato)..."
                          className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1 text-[11px] text-slate-300"
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 3. Modular 9-piece Ficha */}
            <div className="bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 space-y-3">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="text-xs font-black uppercase tracking-wider text-amber-300">
                  3. Ficha por piezas (9:16 · &gt;62 s · Inglés)
                </div>
                {draft.draw && (
                  <span className="text-[11px] text-emerald-300 font-bold">
                    Sorteo real · semilla {draft.draw.seedHex}
                  </span>
                )}
              </div>
              {!draft.winner ? (
                <p className="text-xs text-slate-400">
                  Pulsa <strong className="text-emerald-300">«Sortear al azar»</strong> para elegir una propuesta ganadora y editar aquí sus 9 piezas.
                </p>
              ) : (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                    <input
                      type="text"
                      value={draft.winner.formatName}
                      onChange={(e) => {
                        setDraft({ ...draft, winner: { ...draft.winner!, formatName: e.target.value } });
                        setDirty(true);
                      }}
                      placeholder="Nombre del formato"
                      className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs font-bold text-amber-200"
                    />
                    <input
                      type="text"
                      value={draft.winner.topic}
                      onChange={(e) => {
                        setDraft({ ...draft, winner: { ...draft.winner!, topic: e.target.value } });
                        setDirty(true);
                      }}
                      placeholder="Tema histórico elegido"
                      className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-100"
                    />
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min={63}
                        value={draft.winner.durationSec}
                        onChange={(e) => {
                          setDraft({
                            ...draft,
                            winner: { ...draft.winner!, durationSec: Math.max(63, Number(e.target.value) || 63) },
                          });
                          setDirty(true);
                        }}
                        className="w-20 bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-100"
                      />
                      <span className="text-xs text-slate-400">segundos (&gt;62 s)</span>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                    {PIECE_FIELDS.map(({ key, label, placeholder }) => (
                      <div key={key} className="space-y-1">
                        <label className="text-[11px] font-bold text-amber-300/90">{label}</label>
                        <textarea
                          rows={2}
                          value={draft.winner!.pieces[key]}
                          onChange={(e) => {
                            setDraft({
                              ...draft,
                              winner: {
                                ...draft.winner!,
                                pieces: { ...draft.winner!.pieces, [key]: e.target.value },
                              },
                            });
                            setDirty(true);
                          }}
                          placeholder={placeholder}
                          className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-200"
                        />
                      </div>
                    ))}
                  </div>
                  <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-200 flex items-center gap-1.5">
                        <CheckCircle2 className={`w-4 h-4 ${draft.factCheckStatus === 'verified' ? 'text-emerald-400' : 'text-slate-500'}`} />
                        Comprobación histórica (antes de grabar voz)
                      </span>
                      <select
                        value={draft.factCheckStatus}
                        onChange={(e) => {
                          setDraft({ ...draft, factCheckStatus: e.target.value as 'pending' | 'verified' });
                          setDirty(true);
                        }}
                        className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200"
                      >
                        <option value="pending">Pendiente</option>
                        <option value="verified">Comprobado</option>
                      </select>
                    </div>
                    <textarea
                      rows={2}
                      value={draft.factCheckSources}
                      onChange={(e) => {
                        setDraft({ ...draft, factCheckSources: e.target.value });
                        setDirty(true);
                      }}
                      placeholder="Fuentes comprobadas / notas del Fact Checker..."
                      className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-200"
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
