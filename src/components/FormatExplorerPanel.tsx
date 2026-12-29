import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Compass, Dices, Bookmark, Copy, Plus, Save, CheckCircle2, AlertCircle, Trash2, Globe, Sparkles, Film, Layers } from 'lucide-react';
import { getTunnelAccessToken } from '../utils/mediaBridge';
import { reconcileSaveDraft } from '../utils/formatExplorerDraft';
import { ViewerReviewCard } from './ViewerReviewCard';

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

export type DesignEvidenceTypeUI = 'observed' | 'mixed' | 'hypothesis';

export interface DesignDetailRationaleUI {
  label: string;
  whyChosen: string;
  origin: string;
  whyTrending: string;
  viralPotential: string;
  evidenceType: DesignEvidenceTypeUI;
  exampleUrl?: string;
  exampleNote?: string;
}

export type DesignRationaleMapUI = Record<string, DesignDetailRationaleUI>;

export interface FormatProposalUI {
  id: string;
  formatName: string;
  topic: string;
  durationSec: number;
  ideaOrigin: string;
  factCheckNotes: string;
  pieces: FormatPiecesUI;
  designRationale?: DesignRationaleMapUI;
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
  parentFormatId?: string;
  aspectRatio: '9:16';
  language: 'en';
  durationSec: number;
  pieces: FormatPiecesUI;
  designRationale?: DesignRationaleMapUI;
  exampleTopic: string;
  exampleNote: string;
  resultsNote: string;
  timesUsed: number;
}

export interface FormatRunUI {
  runId: string;
  formatId: string;
  createdAt: number;
  updatedAt: number;
  estado: 'ficha_borrador' | 'esperando_ok_ficha' | 'aprobado_producir' | 'produciendo' | 'revisando_gemini' | 'esperando_ok_video' | 'publicado' | 'descartado';
  topic: string;
  epocaLugar: string;
  resumen: string;
  factCheckStatus: 'pending' | 'verified';
  scriptText?: string;
  durationSec?: number;
  colaVideoId?: string;
  okRaydel: boolean;
  geminiReview?: { score?: number; veredicto?: string; resumen?: string; reviewedAt?: number };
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

const EVIDENCE_META: Record<DesignEvidenceTypeUI, { label: string; cls: string }> = {
  observed: { label: 'Visto directo', cls: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300' },
  mixed: { label: 'Mixto (visto + hipótesis)', cls: 'bg-amber-500/15 border-amber-500/40 text-amber-300' },
  hypothesis: { label: 'Hipótesis / patrón', cls: 'bg-slate-800 border-slate-600 text-slate-300' },
};

const isSafeHttpUrl = (url?: string): boolean => Boolean(url && /^https?:\/\//i.test(url.trim()));

const RationaleCardsView: React.FC<{ rationale?: DesignRationaleMapUI }> = ({ rationale }) => {
  const entries = rationale ? Object.entries(rationale) : [];
  if (entries.length === 0) {
    return (
      <p className="text-[11px] text-slate-400">
        Aún sin explicación por detalle. Incluye por qué se escogió, de dónde viene, por qué está en tendencia y su potencial viral.
      </p>
    );
  }
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
      {entries.map(([key, item]) => {
        const meta = EVIDENCE_META[item.evidenceType] || EVIDENCE_META.hypothesis;
        return (
          <div key={key} className="bg-slate-950/90 border border-slate-800 rounded-xl p-2.5 space-y-1.5 text-[11px]">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="font-black text-amber-200">{item.label || key}</span>
              <span className={`px-2 py-0.5 rounded-full border text-[10px] font-bold ${meta.cls}`}>{meta.label}</span>
            </div>
            {item.whyChosen && (
              <div><span className="text-slate-400 font-bold">Por qué se escogió: </span><span className="text-slate-200">{item.whyChosen}</span></div>
            )}
            {item.origin && (
              <div><span className="text-slate-400 font-bold">De dónde viene: </span><span className="text-slate-200">{item.origin}</span></div>
            )}
            {item.whyTrending && (
              <div><span className="text-slate-400 font-bold">Por qué está en tendencia: </span><span className="text-slate-200">{item.whyTrending}</span></div>
            )}
            {item.viralPotential && (
              <div><span className="text-slate-400 font-bold">Potencial viral: </span><span className="text-emerald-200/95">{item.viralPotential}</span></div>
            )}
            {(isSafeHttpUrl(item.exampleUrl) || item.exampleNote) && (
              <div className="pt-0.5 flex flex-wrap items-center gap-2 text-[10px]">
                {isSafeHttpUrl(item.exampleUrl) && (
                  <a
                    href={item.exampleUrl!.trim()}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-amber-300 underline hover:text-amber-200 font-bold"
                  >
                    Ver ejemplo
                  </a>
                )}
                {item.exampleNote && <span className="text-slate-400">{item.exampleNote}</span>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

export const FormatExplorerPanel: React.FC<{
  api: (pathname: string) => string;
  notify?: (msg: string) => void;
}> = ({ api, notify }) => {
  const [subTab, setSubTab] = useState<'experiment' | 'formats'>('experiment');
  const [experiments, setExperiments] = useState<FormatExperimentUI[]>([]);
  const [formats, setFormats] = useState<SavedFormatUI[]>([]);
  const [runs, setRuns] = useState<FormatRunUI[]>([]);
  const [pieceLibrary, setPieceLibrary] = useState<Partial<Record<keyof FormatPiecesUI, string[]>>>({});
  const [selectedId, setSelectedId] = useState<string>('');
  const selectedIdRef = useRef<string>('');
  selectedIdRef.current = selectedId;
  const draftVersionRef = useRef<number>(0);
  const bumpDraftVersion = () => {
    draftVersionRef.current += 1;
  };
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [geminiHint, setGeminiHint] = useState('');
  const [geminiOut, setGeminiOut] = useState<{ task: string; text: string } | null>(null);
  const [error, setError] = useState('');
  const [dirty, setDirty] = useState(false);
  const [showLibrary, setShowLibrary] = useState(false);
  const [expandedRationaleFmtId, setExpandedRationaleFmtId] = useState<string>('');
  const [openRenderRunId, setOpenRenderRunId] = useState<string>('');
  const [runAssets, setRunAssets] = useState<Record<string, {
    timelineFile: string | null;
    scriptFile: string | null;
    topClips: string[];
    bottomClips: string[];
    voiceFiles: string[];
    musicFiles: string[];
    masterAudioFiles: string[];
    existingOutputs: string[];
    nextOutputFile: string;
  }>>({});
  const [runJobStatus, setRunJobStatus] = useState<Record<string, {
    status: 'idle' | 'running' | 'done' | 'error';
    phase: string;
    outputFileName?: string;
    subtitlesCount?: number;
    error?: string;
  }>>({});
  const [runOpts, setRunOpts] = useState<Record<string, {
    includeSubtitles: boolean;
    voiceBRadioFilter: boolean;
    normalizeLoudness: boolean;
    useExistingMasterAudio: boolean;
    allowTtsSpend: boolean;
    sharedAssetsRunId: string;
    customCuesJson: string;
  }>>({});
  const [runPreviewText, setRunPreviewText] = useState<Record<string, string>>({});
  const pollTimersRef = useRef<Record<string, ReturnType<typeof setInterval>>>({});
  const pollMetaRef = useRef<Record<string, { seq: number; jobId: string; failures: number }>>({});

  useEffect(() => {
    return () => {
      Object.values(pollTimersRef.current).forEach((t) => clearInterval(t));
      pollTimersRef.current = {};
      pollMetaRef.current = {};
    };
  }, []);

  const defaultRunOpt = () => ({
    includeSubtitles: true,
    voiceBRadioFilter: true,
    normalizeLoudness: true,
    useExistingMasterAudio: false,
    allowTtsSpend: false,
    sharedAssetsRunId: '',
    customCuesJson: '',
  });

  const loadRunAssets = async (runId: string, sharedId = '') => {
    try {
      const qs = sharedId.trim() ? `?sharedAssetsRunId=${encodeURIComponent(sharedId.trim())}` : '';
      const resp = await feFetch(`/api/format-explorer/runs/${encodeURIComponent(runId)}/assets${qs}`, { cache: 'no-store' });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudieron leer los archivos del run.');
      setRunAssets((prev) => ({ ...prev, [runId]: data }));
    } catch (e: any) {
      setError(String(e?.message || 'Error leyendo archivos del run.'));
    }
  };

  const stopRunPoll = (runId: string) => {
    if (pollTimersRef.current[runId]) {
      clearInterval(pollTimersRef.current[runId]);
      delete pollTimersRef.current[runId];
    }
    if (pollMetaRef.current[runId]) {
      pollMetaRef.current[runId].seq += 1;
    }
  };

  const pollRunStatus = (runId: string, expectedJobId = '') => {
    stopRunPoll(runId);
    const nextSeq = (pollMetaRef.current[runId]?.seq || 0) + 1;
    pollMetaRef.current[runId] = { seq: nextSeq, jobId: expectedJobId, failures: 0 };
    const MAX_FAILURES = 5;

    const failPoll = () => {
      const meta = pollMetaRef.current[runId];
      if (!meta || meta.seq !== nextSeq) return;
      meta.failures += 1;
      if (meta.failures >= MAX_FAILURES) {
        stopRunPoll(runId);
        setError(`Se perdió la conexión al seguir el montaje de ${runId}. Recarga para comprobar su estado.`);
      }
    };

    const check = async () => {
      const curMeta = pollMetaRef.current[runId];
      if (!curMeta || curMeta.seq !== nextSeq) return;
      try {
        const resp = await feFetch(`/api/format-explorer/runs/${encodeURIComponent(runId)}/render-status`, { cache: 'no-store' });
        const data = await resp.json();
        const afterMeta = pollMetaRef.current[runId];
        if (!afterMeta || afterMeta.seq !== nextSeq) return;
        if (!resp.ok || !data?.ok || !data.job) {
          failPoll();
          return;
        }
        afterMeta.failures = 0;
        // Ignore stale status responses belonging to an earlier job.
        if (afterMeta.jobId && data.job.jobId && data.job.jobId !== afterMeta.jobId) return;
        setRunJobStatus((prev) => ({ ...prev, [runId]: data.job }));
        if (data.job.status === 'done' || data.job.status === 'error' || data.job.status === 'idle') {
          stopRunPoll(runId);
          if (data.job.status === 'done') {
            toast(`Montaje listo: output/${data.job.outputFileName}`);
            void loadRunAssets(runId, runOpts[runId]?.sharedAssetsRunId || '');
          }
        }
      } catch {
        failPoll();
      }
    };
    void check();
    pollTimersRef.current[runId] = setInterval(() => void check(), 2500);
  };

  const toggleRunAssembly = (runId: string) => {
    if (openRenderRunId === runId) {
      stopRunPoll(runId);
      setOpenRenderRunId('');
      return;
    }
    setOpenRenderRunId(runId);
    const curOpt = runOpts[runId] || defaultRunOpt();
    setRunOpts((prev) => ({ ...prev, [runId]: curOpt }));
    void loadRunAssets(runId, curOpt.sharedAssetsRunId);
    pollRunStatus(runId);
  };

  const previewRunSubtitles = async (runId: string) => {
    const opt = runOpts[runId] || defaultRunOpt();
    let parsedCues: unknown;
    if (opt.customCuesJson.trim()) {
      try {
        parsedCues = JSON.parse(opt.customCuesJson);
      } catch {
        setError('El JSON de subtítulos personalizados no es válido.');
        return;
      }
    }
    setError('');
    try {
      const resp = await feFetch(`/api/format-explorer/runs/${encodeURIComponent(runId)}/render-subtitles-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(parsedCues ? { subtitleCues: parsedCues } : {}) }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo generar vista previa.');
      const sample = (data.subtitleCues || [])
        .slice(0, 4)
        .map((c: any) => `[${Number(c.startSec).toFixed(1)}–${Number(c.endSec).toFixed(1)}s ${c.speaker || 'VOICE_A'}] ${c.text}`)
        .join('\n');
      setRunPreviewText((prev) => ({
        ...prev,
        [runId]: `${data.subtitleCues?.length || 0} subtítulos · salida prevista: output/${data.nextOutputFile}${sample ? `\n${sample}` : ''}`,
      }));
    } catch (e: any) {
      setError(String(e?.message || 'Error generando vista previa de subtítulos.'));
    }
  };

  const launchRunRender = async (runId: string) => {
    const opt = runOpts[runId] || defaultRunOpt();
    let parsedCues: unknown;
    if (opt.customCuesJson.trim()) {
      try {
        parsedCues = JSON.parse(opt.customCuesJson);
      } catch {
        setError('El JSON de subtítulos personalizados no es válido.');
        return;
      }
    }
    setError('');
    try {
      const resp = await feFetch(`/api/format-explorer/runs/${encodeURIComponent(runId)}/render-fe001`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          includeSubtitles: opt.includeSubtitles,
          voiceBRadioFilter: opt.voiceBRadioFilter,
          normalizeLoudness: opt.normalizeLoudness,
          useExistingMasterAudio: opt.useExistingMasterAudio,
          allowTtsSpend: opt.allowTtsSpend,
          ...(opt.sharedAssetsRunId.trim() ? { sharedAssetsRunId: opt.sharedAssetsRunId.trim() } : {}),
          ...(parsedCues ? { subtitleCues: parsedCues } : {}),
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo iniciar el montaje.');
      setRunJobStatus((prev) => ({ ...prev, [runId]: data.job }));
      toast(`Montaje iniciado → output/${data.job?.outputFileName}`);
      pollRunStatus(runId, String(data.job?.jobId || ''));
    } catch (e: any) {
      setError(String(e?.message || 'Error iniciando montaje.'));
    }
  };

  // Editable draft of the selected experiment
  const [draft, setDraft] = useState<FormatExperimentUI | null>(null);
  const [formatEdits, setFormatEdits] = useState<Record<string, { exampleNote: string; resultsNote: string }>>({});

  const markDirty = () => {
    bumpDraftVersion();
    setDirty(true);
  };

  const hasDirtyFormatEdits = Object.entries(formatEdits).some(([fmtId, ed]) => {
    const orig = formats.find((f) => f.id === fmtId);
    if (!orig) return false;
    return ed.exampleNote !== (orig.exampleNote || '') || ed.resultsNote !== (orig.resultsNote || '');
  });

  const confirmDiscardIfDirty = (): boolean => {
    if (!dirty && !hasDirtyFormatEdits) return true;
    return window.confirm('Tienes cambios sin guardar. ¿Descartarlos?');
  };

  const toast = (m: string) => {
    if (notify) notify(m);
  };

  const feFetch = useCallback(
    (pathname: string, init: RequestInit = {}) => {
      const token = getTunnelAccessToken();
      const headers = new Headers(init.headers);
      if (token && !headers.has('X-Huellas-Access')) headers.set('X-Huellas-Access', token);
      return fetch(api(pathname), { ...init, headers });
    },
    [api]
  );

  const loadState = useCallback(
    async (preferExpId?: string) => {
      setLoading(true);
      setError('');
      try {
        const resp = await feFetch('/api/format-explorer/state', { cache: 'no-store' });
        const data = await resp.json();
        if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo cargar Format Explorer.');
        const exps: FormatExperimentUI[] = Array.isArray(data.experiments) ? data.experiments : [];
        const fmts: SavedFormatUI[] = Array.isArray(data.formats) ? data.formats : [];
        setExperiments(exps);
        setFormats(fmts);
        setRuns(Array.isArray(data.runs) ? data.runs : []);
        setPieceLibrary(data.pieceLibrary && typeof data.pieceLibrary === 'object' ? data.pieceLibrary : {});
        const targetId = preferExpId || selectedIdRef.current || exps[0]?.id || '';
        const found = exps.find((e) => e.id === targetId) || exps[0] || null;
        bumpDraftVersion();
        setSelectedId(found?.id || '');
        setDraft(found ? JSON.parse(JSON.stringify(found)) : null);
        setDirty(false);
      } catch (e: any) {
        setError(String(e?.message || 'Error al cargar Format Explorer.'));
      } finally {
        setLoading(false);
      }
    },
    [feFetch]
  );

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const askGemini = async (task: 'research_and_propose' | 'script' | 'review') => {
    if (!draft) return;
    let current = draft;
    if (dirty) {
      const saved = await saveDraft();
      if (!saved) return;
      current = saved;
    }
    const reqExpId = current.id;
    const reqVersion = draftVersionRef.current;
    setBusy(true);
    setError('');
    setGeminiOut(null);
    try {
      const resp = await feFetch(`/api/format-explorer/experiments/${encodeURIComponent(reqExpId)}/ask-gemini`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task, hint: geminiHint.trim() || undefined }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'Gemini Web no pudo responder.');
      if (data.experiment) {
        setExperiments((prev) => prev.map((e) => (e.id === data.experiment.id ? data.experiment : e)));
      }
      const sameActiveDraft = selectedIdRef.current === reqExpId && draftVersionRef.current === reqVersion;
      if (data.experiment && sameActiveDraft) {
        bumpDraftVersion();
        setDraft(JSON.parse(JSON.stringify(data.experiment)));
        setDirty(false);
      }
      if (!sameActiveDraft) {
        toast('Gemini respondió para otro experimento; tu borrador actual se conservó intacto.');
        return;
      }
      if (task === 'research_and_propose' && data.parsed) {
        toast(`Gemini devolvió estudio de 6 redes y ${data.proposalsCount || 0} propuestas (>62 s, inglés, sin docs).`);
      } else {
        setGeminiOut({ task, text: String(data.rawResponse || '') });
        toast(task === 'script' ? 'Guion generado por Gemini (revísalo y verifica fuentes).' : 'Revisión de Gemini lista.');
      }
    } catch (e: any) {
      setError(String(e?.message || 'Error consultando Gemini Web.'));
    } finally {
      setBusy(false);
    }
  };

  const createRunForFormat = async (fmt: SavedFormatUI) => {
    setBusy(true);
    setError('');
    try {
      const resp = await feFetch('/api/format-explorer/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ formatId: fmt.id, topic: fmt.exampleTopic || '' }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo crear la pieza.');
      setRuns((prev) => [data.run, ...prev]);
      toast(`Pieza ${data.run.runId} creada con el formato «${fmt.name}».`);
    } catch (e: any) {
      setError(String(e?.message || 'Error creando pieza.'));
    } finally {
      setBusy(false);
    }
  };

  const updateRunField = async (runId: string, patch: Record<string, unknown>) => {
    setBusy(true);
    setError('');
    try {
      const resp = await feFetch(`/api/format-explorer/runs/${encodeURIComponent(runId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo actualizar la pieza.');
      setRuns((prev) => prev.map((r) => (r.runId === runId ? data.run : r)));
    } catch (e: any) {
      setError(String(e?.message || 'Error actualizando pieza.'));
    } finally {
      setBusy(false);
    }
  };

  const selectExperiment = (exp: FormatExperimentUI) => {
    if (!confirmDiscardIfDirty()) return;
    bumpDraftVersion();
    setSelectedId(exp.id);
    setDraft(JSON.parse(JSON.stringify(exp)));
    setDirty(false);
    setSubTab('experiment');
  };

  const createNewExperiment = async () => {
    if (!confirmDiscardIfDirty()) return;
    const reqVersion = draftVersionRef.current;
    setBusy(true);
    setError('');
    try {
      const resp = await feFetch('/api/format-explorer/experiments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo crear el experimento.');
      const created: FormatExperimentUI = data.experiment;
      setExperiments((prev) => [created, ...prev.filter((e) => e.id !== created.id)]);
      if (draftVersionRef.current === reqVersion) {
        bumpDraftVersion();
        setSelectedId(created.id);
        setDraft(JSON.parse(JSON.stringify(created)));
        setDirty(false);
        setSubTab('experiment');
      }
      toast('Nuevo experimento creado (9:16 · >62 s · Inglés).');
    } catch (e: any) {
      setError(String(e?.message || 'Error creando experimento.'));
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = async (): Promise<FormatExperimentUI | null> => {
    if (!draft) return null;
    if (draft.proposals.length > 20) {
      setError(`Máximo 20 propuestas por experimento (tienes ${draft.proposals.length}). Quita alguna antes de guardar.`);
      return null;
    }
    const reqExpId = draft.id;
    const reqVersion = draftVersionRef.current;
    setBusy(true);
    setError('');
    try {
      const resp = await feFetch(`/api/format-explorer/experiments/${encodeURIComponent(reqExpId)}`, {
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
      setExperiments((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));
      if (selectedIdRef.current !== reqExpId || draftVersionRef.current !== reqVersion) {
        if (selectedIdRef.current === reqExpId) {
          setDraft((prev) =>
            reconcileSaveDraft({
              reqExpId,
              reqVersion,
              selectedId: selectedIdRef.current,
              currentVersion: draftVersionRef.current,
              currentDraft: prev,
              serverUpdated: updated,
            }).draft
          );
          setDirty(true);
        }
        toast('Ficha guardada; se conservaron tus cambios posteriores sin lanzar la siguiente acción.');
        return null;
      }
      const next = reconcileSaveDraft({
        reqExpId,
        reqVersion,
        selectedId: selectedIdRef.current,
        currentVersion: draftVersionRef.current,
        currentDraft: draft,
        serverUpdated: updated,
      });
      if (next.bumpVersion) bumpDraftVersion();
      setDraft(next.draft);
      setDirty(next.dirty);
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
    const reqExpId = current.id;
    const reqVersion = draftVersionRef.current;
    setBusy(true);
    setError('');
    try {
      const resp = await feFetch(`/api/format-explorer/experiments/${encodeURIComponent(reqExpId)}/draw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo sortear.');
      const updated: FormatExperimentUI = data.experiment;
      setExperiments((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));
      if (selectedIdRef.current === reqExpId && draftVersionRef.current === reqVersion) {
        bumpDraftVersion();
        setDraft(JSON.parse(JSON.stringify(updated)));
        setDirty(false);
      }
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
    let overwrite = false;
    let baseFormatUpdatedAt: number | undefined;
    let baseExperimentUpdatedAt: number | undefined;
    if (current.savedFormatId) {
      const existingFmt = formats.find((f) => f.id === current.savedFormatId);
      if (existingFmt) {
        const okReplace = window.confirm(
          `Este experimento ya está vinculado al formato guardado «${existingFmt.name}». ¿Reemplazarlo con esta ficha?`
        );
        if (!okReplace) return;
        overwrite = true;
        baseFormatUpdatedAt = existingFmt.updatedAt;
        baseExperimentUpdatedAt = current.updatedAt;
      }
    }
    const reqExpId = current.id;
    const reqVersion = draftVersionRef.current;
    setBusy(true);
    setError('');
    try {
      const resp = await feFetch(`/api/format-explorer/experiments/${encodeURIComponent(reqExpId)}/save-format`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: current.winner?.formatName || '',
          ...(overwrite ? { overwrite: true, baseFormatUpdatedAt, baseExperimentUpdatedAt } : {}),
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo guardar el formato.');
      const savedFmt: SavedFormatUI = data.format;
      const savedExp: FormatExperimentUI = data.experiment;
      setFormats((prev) => {
        const idx = prev.findIndex((f) => f.id === savedFmt.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = savedFmt;
          return next;
        }
        return [savedFmt, ...prev];
      });
      setExperiments((prev) => prev.map((e) => (e.id === savedExp.id ? savedExp : e)));
      if (selectedIdRef.current === reqExpId && draftVersionRef.current === reqVersion) {
        bumpDraftVersion();
        setDraft(JSON.parse(JSON.stringify(savedExp)));
        setDirty(false);
      }
      // Refresh pieceLibrary silently without wiping draft or unsaved formatEdits
      try {
        const stResp = await feFetch('/api/format-explorer/state', { cache: 'no-store' });
        const stData = await stResp.json();
        if (stResp.ok && stData?.ok && stData.pieceLibrary && typeof stData.pieceLibrary === 'object') {
          setPieceLibrary(stData.pieceLibrary);
        }
      } catch {}
      toast(`Formato «${savedFmt.name}» guardado para reutilizar.`);
    } catch (e: any) {
      setError(String(e?.message || 'Error al guardar formato.'));
    } finally {
      setBusy(false);
    }
  };

  const cloneSavedFormat = async (formatId: string) => {
    if (!confirmDiscardIfDirty()) return;
    const reqVersion = draftVersionRef.current;
    setBusy(true);
    setError('');
    try {
      const resp = await feFetch(`/api/format-explorer/formats/${encodeURIComponent(formatId)}/clone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo clonar el formato.');
      const cloned: FormatExperimentUI = data.experiment;
      setExperiments((prev) => [cloned, ...prev.filter((e) => e.id !== cloned.id)]);
      setFormats((prev) =>
        prev.map((f) => (f.id === formatId ? { ...f, timesUsed: (Number(f.timesUsed) || 0) + 1 } : f))
      );
      if (draftVersionRef.current === reqVersion) {
        bumpDraftVersion();
        setSelectedId(cloned.id);
        setDraft(JSON.parse(JSON.stringify(cloned)));
        setDirty(false);
        setSubTab('experiment');
      }
      toast('Nuevo experimento listo con el mismo formato («Hacer otro igual»).');
    } catch (e: any) {
      setError(String(e?.message || 'Error al clonar formato.'));
    } finally {
      setBusy(false);
    }
  };

  const saveFormatResultNotes = async (fmt: SavedFormatUI) => {
    const ed = formatEdits[fmt.id];
    if (!ed) return;
    const sent = { exampleNote: ed.exampleNote, resultsNote: ed.resultsNote };
    setBusy(true);
    setError('');
    try {
      const resp = await feFetch(`/api/format-explorer/formats/${encodeURIComponent(fmt.id)}/results`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...sent, baseUpdatedAt: fmt.updatedAt }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudieron guardar los resultados.');
      setFormats((prev) => prev.map((f) => (f.id === fmt.id ? data.format : f)));
      setFormatEdits((prev) => {
        const curEd = prev[fmt.id];
        if (!curEd || curEd.exampleNote !== sent.exampleNote || curEd.resultsNote !== sent.resultsNote) {
          return prev;
        }
        const next = { ...prev };
        delete next[fmt.id];
        return next;
      });
      toast(`Resultados de «${fmt.name}» guardados.`);
    } catch (e: any) {
      setError(String(e?.message || 'Error guardando resultados.'));
    } finally {
      setBusy(false);
    }
  };

  const addProposal = () => {
    if (!draft) return;
    if (draft.proposals.length >= 20) {
      setError('Máximo 20 propuestas por experimento. Quita alguna antes de añadir otra.');
      return;
    }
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
    markDirty();
  };

  const removeProposal = (propId: string) => {
    if (!draft) return;
    setDraft({ ...draft, proposals: draft.proposals.filter((p) => p.id !== propId) });
    markDirty();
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
                    {fmt.designRationale && Object.keys(fmt.designRationale).length > 0 && (
                      <div className="border-t border-slate-800 pt-2 space-y-2">
                        <button
                          type="button"
                          onClick={() => setExpandedRationaleFmtId((cur) => (cur === fmt.id ? '' : fmt.id))}
                          className="text-[11px] font-bold text-amber-300 hover:text-amber-200 cursor-pointer"
                        >
                          {expandedRationaleFmtId === fmt.id ? '▾' : '▸'} Por qué se escogió cada detalle ({Object.keys(fmt.designRationale).length})
                        </button>
                        {expandedRationaleFmtId === fmt.id && <RationaleCardsView rationale={fmt.designRationale} />}
                      </div>
                    )}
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
                    <div className="border-t border-slate-800 pt-2 space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-bold text-slate-300 flex items-center gap-1">
                          <Film className="w-3.5 h-3.5 text-amber-300" /> Piezas / videos ({runs.filter((r) => r.formatId === fmt.id).length})
                        </span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => createRunForFormat(fmt)}
                          className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-200 text-[11px] font-bold cursor-pointer"
                        >
                          + Nuevo video
                        </button>
                      </div>
                      {runs.filter((r) => r.formatId === fmt.id).map((run) => {
                        const isOpen = openRenderRunId === run.runId;
                        const assets = runAssets[run.runId];
                        const job = runJobStatus[run.runId];
                        const opt = runOpts[run.runId] || defaultRunOpt();
                        return (
                          <div key={run.runId} className="bg-slate-950/90 border border-slate-800 rounded-lg px-2.5 py-1.5 space-y-2 text-[11px]">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-slate-200 font-bold truncate max-w-[180px]">{run.runId}{run.topic ? ` · ${run.topic}` : ''}</span>
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => toggleRunAssembly(run.runId)}
                                  className="px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 text-[10px] font-bold cursor-pointer"
                                >
                                  {isOpen ? 'Cerrar montaje' : 'Montar video'}
                                </button>
                                <select
                                  value={run.estado}
                                  onChange={(e) => void updateRunField(run.runId, { estado: e.target.value })}
                                  className="bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 text-[10px] text-slate-200"
                                >
                                  <option value="ficha_borrador">Borrador</option>
                                  <option value="esperando_ok_ficha">Espera OK ficha</option>
                                  <option value="aprobado_producir">Aprobado producir</option>
                                  <option value="produciendo">Produciendo</option>
                                  <option value="revisando_gemini">Revisando Gemini</option>
                                  <option value="esperando_ok_video">Espera OK video</option>
                                  <option value="publicado">Publicado</option>
                                  <option value="descartado">Descartado</option>
                                </select>
                                <label className="flex items-center gap-1 text-[10px] text-emerald-300 cursor-pointer">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(run.okRaydel)}
                                    onChange={(e) => void updateRunField(run.runId, { okRaydel: e.target.checked })}
                                  />
                                  OK
                                </label>
                              </div>
                            </div>
                            {isOpen && (
                              <div className="border-t border-slate-800 pt-2 space-y-2 text-[10px]">
                                {assets && (
                                  <div className="text-slate-400">
                                    Timeline: <span className="text-slate-200">{assets.timelineFile || 'falta'}</span> ·
                                    Clips arriba/abajo: <span className="text-slate-200">{assets.topClips.length}/{assets.bottomClips.length}</span> ·
                                    Voces: <span className="text-slate-200">{assets.voiceFiles.length}</span> ·
                                    Músicas: <span className="text-slate-200">{assets.musicFiles.length}</span> ·
                                    Próxima salida: <span className="text-amber-300">output/{assets.nextOutputFile}</span>
                                  </div>
                                )}
                                <div className="flex flex-wrap gap-2">
                                  <input
                                    type="text"
                                    value={opt.sharedAssetsRunId}
                                    onChange={(e) => setRunOpts((p) => ({ ...p, [run.runId]: { ...opt, sharedAssetsRunId: e.target.value } }))}
                                    placeholder="Run compartido de clips (ej. FE-001-v1)"
                                    className="flex-1 min-w-[160px] bg-slate-900 border border-slate-700 rounded px-2 py-1 text-slate-200"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => void loadRunAssets(run.runId, opt.sharedAssetsRunId)}
                                    className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold cursor-pointer"
                                  >
                                    Recargar archivos
                                  </button>
                                </div>
                                <div className="flex flex-wrap gap-x-3 gap-y-1 text-slate-300">
                                  <label className="flex items-center gap-1 cursor-pointer">
                                    <input
                                      type="checkbox"
                                      checked={opt.includeSubtitles}
                                      onChange={(e) => setRunOpts((p) => ({ ...p, [run.runId]: { ...opt, includeSubtitles: e.target.checked } }))}
                                    />
                                    Subtítulos legibles (≥ 2.6% H)
                                  </label>
                                  <label className="flex items-center gap-1 cursor-pointer">
                                    <input
                                      type="checkbox"
                                      checked={opt.voiceBRadioFilter}
                                      onChange={(e) => setRunOpts((p) => ({ ...p, [run.runId]: { ...opt, voiceBRadioFilter: e.target.checked } }))}
                                    />
                                    Radio antigua VOICE_B
                                  </label>
                                  <label className="flex items-center gap-1 cursor-pointer">
                                    <input
                                      type="checkbox"
                                      checked={opt.normalizeLoudness}
                                      onChange={(e) => setRunOpts((p) => ({ ...p, [run.runId]: { ...opt, normalizeLoudness: e.target.checked } }))}
                                    />
                                    Normalizar (-1.5 dBFS TP)
                                  </label>
                                  <label className="flex items-center gap-1 cursor-pointer">
                                    <input
                                      type="checkbox"
                                      checked={opt.useExistingMasterAudio}
                                      onChange={(e) => setRunOpts((p) => ({ ...p, [run.runId]: { ...opt, useExistingMasterAudio: e.target.checked } }))}
                                    />
                                    Usar master de audio ya listo
                                  </label>
                                  <label className="flex items-center gap-1 text-amber-300 cursor-pointer">
                                    <input
                                      type="checkbox"
                                      checked={opt.allowTtsSpend}
                                      onChange={(e) => setRunOpts((p) => ({ ...p, [run.runId]: { ...opt, allowTtsSpend: e.target.checked } }))}
                                    />
                                    Permitir gasto TTS si faltan voces
                                  </label>
                                </div>
                                <textarea
                                  rows={2}
                                  value={opt.customCuesJson}
                                  onChange={(e) => setRunOpts((p) => ({ ...p, [run.runId]: { ...opt, customCuesJson: e.target.value } }))}
                                  placeholder="Subtítulos JSON opcionales (vacío = se crean desde beats[])"
                                  className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-slate-200 font-mono text-[10px]"
                                />
                                <div className="flex flex-wrap items-center gap-2">
                                  <button
                                    type="button"
                                    disabled={job?.status === 'running'}
                                    onClick={() => void previewRunSubtitles(run.runId)}
                                    className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-amber-200 font-bold cursor-pointer disabled:opacity-50"
                                  >
                                    Vista previa subtítulos
                                  </button>
                                  <button
                                    type="button"
                                    disabled={job?.status === 'running'}
                                    onClick={() => void launchRunRender(run.runId)}
                                    className="px-2.5 py-1 rounded bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black cursor-pointer disabled:opacity-50"
                                  >
                                    {job?.status === 'running' ? 'Montando…' : `Montar ${assets?.nextOutputFile ? `output/${assets.nextOutputFile}` : 'nueva versión'}`}
                                  </button>
                                </div>
                                {runPreviewText[run.runId] && (
                                  <pre className="whitespace-pre-wrap bg-slate-900 border border-slate-800 rounded p-2 text-slate-300 font-sans">{runPreviewText[run.runId]}</pre>
                                )}
                                {job && job.status !== 'idle' && (
                                  <div className={`rounded px-2 py-1 border ${
                                    job.status === 'done'
                                      ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-200'
                                      : job.status === 'error'
                                        ? 'bg-rose-950/50 border-rose-500/40 text-rose-200'
                                        : 'bg-amber-950/40 border-amber-500/40 text-amber-200'
                                  }`}>
                                    {job.status === 'running' && `En marcha: ${job.phase}`}
                                    {job.status === 'done' && `Listo: output/${job.outputFileName} (${job.subtitlesCount || 0} subtítulos)`}
                                    {job.status === 'error' && `Error: ${job.error}`}
                                  </div>
                                )}
                                {((job?.status === 'done' && job.outputFileName) || (assets?.existingOutputs && assets.existingOutputs.length > 0)) && (() => {
                                  const pickLatest = (files: string[]): string | undefined => {
                                    if (!files.length) return undefined;
                                    const sorted = [...files].sort((a, b) => {
                                      const va = /^v(\d+)\.mp4$/i.exec(a);
                                      const vb = /^v(\d+)\.mp4$/i.exec(b);
                                      if (va && vb) return Number(vb[1]) - Number(va[1]);
                                      if (va) return -1;
                                      if (vb) return 1;
                                      return b.localeCompare(a);
                                    });
                                    return sorted[0];
                                  };
                                  const chosen = job?.status === 'done' && job.outputFileName ? job.outputFileName : pickLatest(assets?.existingOutputs || []);
                                  return (
                                    <ViewerReviewCard
                                      kind="format_explorer"
                                      runId={run.runId}
                                      fileName={chosen}
                                      title={`${run.runId}`}
                                      api={api}
                                      buildHeaders={() => {
                                        const token = getTunnelAccessToken();
                                        return token ? { 'X-Huellas-Access': token } : {};
                                      }}
                                      notify={toast}
                                      compact
                                    />
                                  );
                                })()}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <div className="bg-[#14110d] border border-slate-800 rounded-2xl p-4 space-y-2">
            <button
              type="button"
              onClick={() => setShowLibrary((v) => !v)}
              className="text-xs font-black uppercase tracking-wider text-amber-300 flex items-center gap-1.5 cursor-pointer"
            >
              <Layers className="w-4 h-4" /> Piezas reutilizables guardadas ({showLibrary ? 'ocultar' : 'ver'})
            </button>
            {showLibrary && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2 pt-1 text-[11px]">
                {PIECE_FIELDS.map(({ key, label }) => {
                  const vals = pieceLibrary[key] || [];
                  return (
                    <div key={key} className="bg-slate-950/80 border border-slate-800 rounded-lg p-2 space-y-1">
                      <div className="font-bold text-amber-300/90">{label} ({vals.length})</div>
                      {vals.length === 0 ? (
                        <div className="text-slate-500">Sin opciones todavía</div>
                      ) : (
                        vals.map((v, i) => <div key={i} className="text-slate-300 border-t border-slate-800/80 pt-1">{v}</div>)
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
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
                    markDirty();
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

            {/* Gemini Web Orchestration Bar (doc-free, 5 s queue) */}
            <div className="bg-[#14110d] border border-emerald-500/30 rounded-2xl p-3 flex flex-wrap items-center gap-2">
              <Globe className="w-4 h-4 text-emerald-400 shrink-0" />
              <input
                type="text"
                value={geminiHint}
                onChange={(e) => setGeminiHint(e.target.value)}
                placeholder="Ángulo histórico amplio opcional (nunca lista de documentales)..."
                className="flex-1 min-w-[200px] bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-200"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void askGemini('research_and_propose')}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5" /> {busy ? 'Trabajando…' : 'Investigar 6 redes + proponer'}
              </button>
              {draft.winner && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void askGemini('script')}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-emerald-500/30 font-bold text-xs cursor-pointer disabled:opacity-50"
                  >
                    Generar guion (en)
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void askGemini('review')}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-200 border border-amber-500/30 font-bold text-xs cursor-pointer disabled:opacity-50"
                  >
                    Revisar ficha
                  </button>
                </>
              )}
            </div>

            {geminiOut && (
              <div className="bg-slate-950 border border-emerald-500/30 rounded-2xl p-3 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-black text-emerald-300">
                    {geminiOut.task === 'script' ? 'Guion borrador (Gemini Web · verifica datos antes de voz)' : 'Revisión de ficha (Gemini Web)'}
                  </span>
                  <button type="button" onClick={() => setGeminiOut(null)} className="text-slate-400 hover:text-white cursor-pointer">Cerrar</button>
                </div>
                <pre className="whitespace-pre-wrap break-words text-[11px] text-slate-200 max-h-[320px] overflow-y-auto font-sans">{geminiOut.text}</pre>
              </div>
            )}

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
                            markDirty();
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
                        markDirty();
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
                          markDirty();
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
                  disabled={draft.proposals.length >= 20}
                  title={draft.proposals.length >= 20 ? 'Máximo 20 propuestas por experimento' : 'Añadir propuesta'}
                  onClick={addProposal}
                  className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-200 text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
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
                              markDirty();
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
                              markDirty();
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
                                markDirty();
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
                            markDirty();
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
                        markDirty();
                      }}
                      placeholder="Nombre del formato"
                      className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs font-bold text-amber-200"
                    />
                    <input
                      type="text"
                      value={draft.winner.topic}
                      onChange={(e) => {
                        setDraft({ ...draft, winner: { ...draft.winner!, topic: e.target.value } });
                        markDirty();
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
                          markDirty();
                        }}
                        className="w-20 bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-100"
                      />
                      <span className="text-xs text-slate-400">segundos (&gt;62 s)</span>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                    {PIECE_FIELDS.map(({ key, label, placeholder }) => {
                      const val = draft.winner!.pieces[key] || '';
                      const len = val.trim().length;
                      const over = len > 1000;
                      return (
                        <div key={key} className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <label className="text-[11px] font-bold text-amber-300/90">{label}</label>
                            {len > 850 && (
                              <span className={`text-[10px] font-bold ${over ? 'text-rose-400' : 'text-amber-400'}`}>
                                {len}/1000
                              </span>
                            )}
                          </div>
                          <textarea
                            rows={2}
                            value={val}
                            onChange={(e) => {
                              setDraft({
                                ...draft,
                                winner: {
                                  ...draft.winner!,
                                  pieces: { ...draft.winner!.pieces, [key]: e.target.value },
                                },
                              });
                              markDirty();
                            }}
                            placeholder={placeholder}
                            className={`w-full bg-slate-950 border rounded-lg px-2.5 py-1.5 text-xs text-slate-200 ${
                              over ? 'border-rose-500' : 'border-slate-800'
                            }`}
                          />
                        </div>
                      );
                    })}
                  </div>
                  <div className="bg-slate-950/70 border border-amber-500/20 rounded-xl p-3 space-y-2">
                    <div className="text-xs font-black text-amber-200">
                      Por qué se escogió cada detalle del diseño ({Object.keys(draft.winner.designRationale || {}).length})
                    </div>
                    <RationaleCardsView rationale={draft.winner.designRationale} />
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
                          markDirty();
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
                        markDirty();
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
