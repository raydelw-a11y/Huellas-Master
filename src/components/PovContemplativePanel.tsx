import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getTunnelAccessToken } from '../utils/mediaBridge';
import { reconcileContemplativeLoad, reconcileContemplativeSave } from '../utils/povContemplativeState';

export interface PovContemplativeSceneUI {
  n: number;
  image: string;
  motion: string;
  interaction: string;
  hasPeople: boolean;
  sound: string;
  risky?: boolean;
  editedAt?: number;
}

export interface PovContemplativeRecipeUI {
  place: string;
  dayArc: string;
  openingText: string;
  openingTextSec: number;
  sceneSec?: number;
  riskyFirst: number | null;
  scenes: PovContemplativeSceneUI[];
  notes?: string;
  updatedAt: number;
  version: number;
}

interface SceneStatusUI {
  n: number;
  hasImage: boolean;
  imageFile: string | null;
  imageMark: string;
  hasVideo: boolean;
  videoFile: string | null;
  probe: { exists: boolean; seconds: number; width: number; height: number; hasAudio: boolean };
  valid: boolean;
  clipReview?: { ok: boolean; verdict: string; hasVoice: boolean; hasMusic: boolean; hasExtraText: boolean; summary: string } | null;
  clipReviewValid?: boolean;
  errors: string[];
  warnings: string[];
}

interface PovContemplativePayloadUI {
  ok: boolean;
  docId: string;
  docTitle: string;
  hasFolder: boolean;
  folder: string;
  recipe: PovContemplativeRecipeUI | null;
  groupReview: {
    ok: boolean;
    verdict: 'ok' | 'warn' | 'bad';
    summary: string;
    inconsistentScenes: number[];
    notes: string[];
    recipeVersion: number;
    at: number;
  } | null;
  groupReviewValid: boolean;
  scenesStatus: SceneStatusUI[];
  allImagesReady: boolean;
  allVideosReady: boolean;
  allClipsApproved?: boolean;
  renders: Array<{
    version: number;
    fileName: string;
    durationSec: number;
    width: number;
    height: number;
    audioStream: boolean;
    renderedAt: number;
    recipeVersion: number;
  }>;
  job: {
    docId: string;
    kind: 'images' | 'scenes' | 'render';
    status: 'running' | 'done' | 'error';
    step: string;
    pct: number;
    error?: string;
  } | null;
  reviews: {
    technical: { where: any; result: any; staleResult?: any; matchesCurrentVideo?: boolean };
    viewer: { where: any; result: any; staleResult?: any; matchesCurrentVideo?: boolean };
  };
  colaSummary: string;
}

function buildAuthHeaders(): Record<string, string> {
  const token = getTunnelAccessToken();
  return token ? { 'x-huellas-access': token } : {};
}

function mediaUrl(api: (p: string) => string, docId: string, fileName: string, cacheBust?: string | number): string {
  const base = api(`/api/pov-contemplative/${encodeURIComponent(docId)}/media/${encodeURIComponent(fileName)}`);
  const params = new URLSearchParams();
  const token = getTunnelAccessToken();
  if (token) params.set('hk', token);
  if (cacheBust !== undefined && cacheBust !== '') params.set('v', String(cacheBust));
  const qs = params.toString();
  return qs ? `${base}${base.includes('?') ? '&' : '?'}${qs}` : base;
}

export function PovContemplativePanel(props: {
  docId: string;
  docTitle: string;
  docs: Array<{ id: string; title: string }>;
  onSelectDoc: (docId: string) => void;
  api: (path: string) => string;
  notify: (text: string) => void;
}) {
  const { docId, docs, onSelectDoc, api, notify } = props;
  const [data, setData] = useState<PovContemplativePayloadUI | null>(null);
  const [draft, setDraft] = useState<PovContemplativeRecipeUI | null>(null);
  const [draftDocId, setDraftDocId] = useState<string>('');
  const [draftBaseVersion, setDraftBaseVersion] = useState<number>(0);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  const [engine, setEngine] = useState<'VIDS' | 'FLOW' | 'GEMINI'>('VIDS');
  const [placeHint, setPlaceHint] = useState('');
  const [copied, setCopied] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const activeDocIdRef = useRef(docId);
  activeDocIdRef.current = docId;
  const draftDocIdRef = useRef('');
  draftDocIdRef.current = draftDocId;
  const editEpochRef = useRef(0);
  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    if (!docId) return;
    const reqDocId = docId;
    const reqSeq = ++loadSeqRef.current;
    try {
      const resp = await fetch(api(`/api/pov-contemplative/${encodeURIComponent(reqDocId)}`), {
        headers: buildAuthHeaders(),
        cache: 'no-store',
      });
      const json = await resp.json().catch(() => null);
      if (!resp.ok || !json?.ok) return;
      const rec = reconcileContemplativeLoad<PovContemplativeRecipeUI>({
        activeDocId: activeDocIdRef.current,
        reqDocId,
        responseDocId: json.docId,
        reqSeq,
        latestSeq: loadSeqRef.current,
        current: { draft: null, draftDocId: draftDocIdRef.current, draftBaseVersion: 0, dirty: dirtyRef.current },
        incomingRecipe: json.recipe || null,
      });
      if (!rec.accept) return;
      setData(json as PovContemplativePayloadUI);
      if (rec.next && !dirtyRef.current) {
        setDraft(rec.next.draft);
        setDraftDocId(rec.next.draftDocId);
        setDraftBaseVersion(rec.next.draftBaseVersion);
      }
    } catch {
      /* offline or Mac unreachable */
    }
  }, [api, docId]);

  useEffect(() => {
    activeDocIdRef.current = docId;
    loadSeqRef.current += 1;
    editEpochRef.current += 1;
    setDirty(false);
    setData(null);
    setDraft(null);
    setDraftDocId('');
    setDraftBaseVersion(0);
    void load();
  }, [docId, load]);

  const jobRunning = data?.job?.status === 'running';
  const techRunning = Boolean(data?.reviews?.technical?.where?.running || data?.reviews?.technical?.where?.position > 0);
  const viewerRunning = Boolean(data?.reviews?.viewer?.where?.running || data?.reviews?.viewer?.where?.position > 0);

  useEffect(() => {
    if (!jobRunning && !techRunning && !viewerRunning) return;
    const t = window.setInterval(() => void load(), 4000);
    return () => window.clearInterval(t);
  }, [jobRunning, techRunning, viewerRunning, load]);

  const callJsonFor = async (reqDocId: string, method: string, pathSuffix: string, body?: unknown) => {
    const resp = await fetch(api(`/api/pov-contemplative/${encodeURIComponent(reqDocId)}${pathSuffix}`), {
      method,
      headers: { 'Content-Type': 'application/json', ...buildAuthHeaders() },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || !json?.ok) throw new Error(json?.error || `Error ${resp.status}`);
    return json;
  };

  const generateRecipe = async () => {
    const reqDocId = docId;
    const sentEpoch = editEpochRef.current;
    setBusy('recipe-gen');
    try {
      const json = await callJsonFor(reqDocId, 'POST', '/recipe/generate', { placeHint });
      if (activeDocIdRef.current !== reqDocId || (json.docId && json.docId !== reqDocId)) return;
      setData(json);
      if (editEpochRef.current === sentEpoch) {
        setDraft(json.recipe || null);
        setDraftDocId(reqDocId);
        setDraftBaseVersion(Number(json.recipe?.version) || 0);
        setDirty(false);
      }
      notify('✅ Receta POV Contemplativo lista.');
    } catch (e: any) {
      if (activeDocIdRef.current === reqDocId) notify(`⚠️ ${e?.message || 'No se pudo generar la receta.'}`);
    } finally {
      if (activeDocIdRef.current === reqDocId) setBusy('');
    }
  };

  const saveRecipe = async () => {
    if (!draft) return;
    const reqDocId = docId;
    // Skeptic #1: refuse to save a draft belonging to another documentary.
    if (draftDocIdRef.current !== reqDocId) {
      notify('⚠️ El borrador pertenece a otro documental: recarga antes de guardar.');
      return;
    }
    const sentEpoch = editEpochRef.current;
    // Skeptic #2: ALWAYS send the draft's ORIGINAL baseVersion, never the background-polled data.recipe.version.
    const sentBaseVersion = draftBaseVersion;
    setBusy('recipe-save');
    try {
      const json = await callJsonFor(reqDocId, 'PUT', '/recipe', {
        baseVersion: sentBaseVersion,
        recipe: draft,
      });
      const rec = reconcileContemplativeSave<PovContemplativeRecipeUI>({
        activeDocId: activeDocIdRef.current,
        reqDocId,
        responseDocId: json.docId,
        sentEpoch,
        currentEpoch: editEpochRef.current,
        sentBaseVersion,
        currentDraft: draft,
        savedRecipe: json.recipe || null,
      });
      if (!rec.accept || !rec.next) return;
      setData(json);
      setDraftBaseVersion(rec.next.draftBaseVersion);
      if (!rec.preservedNewerEdits) {
        setDraft(rec.next.draft);
        setDraftDocId(rec.next.draftDocId);
        setDirty(false);
        notify('✅ Receta guardada.');
      } else {
        setDirty(true);
        notify('✅ Versión anterior guardada; tus cambios nuevos siguen pendientes por guardar.');
      }
    } catch (e: any) {
      if (activeDocIdRef.current === reqDocId) notify(`⚠️ ${e?.message || 'No se pudo guardar la receta.'}`);
    } finally {
      if (activeDocIdRef.current === reqDocId) setBusy('');
    }
  };

  const triggerAction = async (key: string, pathSuffix: string, body?: unknown, okMsg?: string) => {
    const reqDocId = docId;
    setBusy(key);
    try {
      await callJsonFor(reqDocId, 'POST', pathSuffix, body);
      if (activeDocIdRef.current !== reqDocId) return;
      if (okMsg) notify(okMsg);
      await load();
    } catch (e: any) {
      if (activeDocIdRef.current === reqDocId) notify(`⚠️ ${e?.message || 'No se pudo completar la acción.'}`);
    } finally {
      if (activeDocIdRef.current === reqDocId) setBusy('');
    }
  };

  const editDraft = (updater: (cur: PovContemplativeRecipeUI) => PovContemplativeRecipeUI) => {
    if (!draft) return;
    editEpochRef.current += 1;
    setDraft(updater(draft));
    setDirty(true);
  };

  const updateScene = (idx: number, patch: Partial<PovContemplativeSceneUI>) => {
    editDraft((cur) => ({ ...cur, scenes: cur.scenes.map((s, i) => (i === idx ? { ...s, ...patch } : s)) }));
  };

  const copyCola = async () => {
    if (!data?.colaSummary) return;
    try {
      await navigator.clipboard.writeText(data.colaSummary);
      setCopied(true);
      notify('📋 Resumen copiado para Cola de Videos.');
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      notify('⚠️ No se pudo copiar al portapapeles.');
    }
  };

  const latestRender = data?.renders && data.renders.length > 0 ? data.renders[data.renders.length - 1] : null;
  const statusByN = new Map((data?.scenesStatus || []).map((s) => [s.n, s]));
  const activeSceneCount = draft?.scenes.length || data?.recipe?.scenes.length || 14;
  const activeSceneSec = draft?.sceneSec || data?.recipe?.sceneSec || (activeSceneCount >= 10 ? 5 : 10);
  const activeCrossfadeSec = activeSceneCount >= 10 ? 0.18 : 0.4;
  const activeTotalSec = Math.round(activeSceneCount * activeSceneSec - Math.max(0, activeSceneCount - 1) * activeCrossfadeSec);

  return (
    <div className="bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 space-y-4 shadow-xl text-slate-100">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-black text-amber-300">
            👁️ POV Contemplativo (9:16 · {activeSceneCount} escenas × {activeSceneSec} s ≈ {activeTotalSec} s)
          </h2>
          <p className="text-[11px] text-slate-400">
            Sin voz, sin música, sin subtítulos y sin aviso final. Un único texto inicial (~4 s), más interacciones físicas/gestuales y audio propio por escena. Independiente del Tráiler 3.
          </p>
        </div>
        <select
          value={docId}
          onChange={(e) => onSelectDoc(e.target.value)}
          className="bg-slate-950 border border-amber-500/40 rounded-xl px-3 py-1.5 text-xs font-bold text-amber-200 outline-none max-w-[360px]"
        >
          {docs.map((d) => (
            <option key={d.id} value={d.id}>
              {d.title}
            </option>
          ))}
        </select>
      </div>

      {/* 1. Receta Gemini editable */}
      <section className="border border-slate-800 rounded-xl p-3 bg-slate-950/60 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-black text-amber-200">1. Receta ({activeSceneCount} escenas desde el documental)</span>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={placeHint}
              onChange={(e) => setPlaceHint(e.target.value)}
              placeholder="Lugar / momento opcional (ej: La Habana, julio 1715)"
              className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1 text-[11px] text-white outline-none w-64"
            />
            <button
              type="button"
              disabled={busy !== '' || jobRunning || !docId}
              onClick={() => void generateRecipe()}
              className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs cursor-pointer disabled:opacity-50"
            >
              {busy === 'recipe-gen' ? 'Pidiendo a Gemini…' : '✨ Pedir receta a Gemini'}
            </button>
            {draft && (
              <button
                type="button"
                disabled={busy !== '' || !dirty}
                onClick={() => void saveRecipe()}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs cursor-pointer disabled:opacity-50"
              >
                {busy === 'recipe-save' ? 'Guardando…' : 'Guardar cambios'}
              </button>
            )}
          </div>
        </div>

        {draft ? (
          <div className="space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
              <label className="text-[11px] text-slate-300 space-y-1">
                <span>Lugar</span>
                <input
                  value={draft.place}
                  onChange={(e) => editDraft((cur) => ({ ...cur, place: e.target.value }))}
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white"
                />
              </label>
              <label className="text-[11px] text-slate-300 space-y-1">
                <span>Arco del día / luz</span>
                <input
                  value={draft.dayArc}
                  onChange={(e) => editDraft((cur) => ({ ...cur, dayArc: e.target.value }))}
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white"
                />
              </label>
              <label className="text-[11px] text-slate-300 space-y-1 md:col-span-1">
                <span>Segundos texto inicial</span>
                <input
                  type="number"
                  min={2}
                  max={8}
                  step={0.5}
                  value={draft.openingTextSec}
                  onChange={(e) => editDraft((cur) => ({ ...cur, openingTextSec: Number(e.target.value) || 4 }))}
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white"
                />
              </label>
              <label className="text-[11px] text-slate-300 space-y-1">
                <span>Escena más arriesgada (primero)</span>
                <select
                  value={draft.riskyFirst ?? ''}
                  onChange={(e) => editDraft((cur) => ({ ...cur, riskyFirst: e.target.value ? Number(e.target.value) : null }))}
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white"
                >
                  <option value="">En orden (1..{activeSceneCount})</option>
                  {draft.scenes.map((s) => (
                    <option key={s.n} value={s.n}>Escena {s.n}</option>
                  ))}
                </select>
              </label>
            </div>
            <label className="block text-[11px] text-slate-300 space-y-1">
              <span>Texto único en pantalla (inicio)</span>
              <input
                value={draft.openingText}
                onChange={(e) => editDraft((cur) => ({ ...cur, openingText: e.target.value }))}
                className="w-full bg-slate-900 border border-amber-500/40 rounded-lg px-2.5 py-1.5 text-xs text-amber-100 font-semibold"
              />
            </label>

            <div className="space-y-2">
              {draft.scenes.map((s, idx) => {
                const st = statusByN.get(s.n);
                return (
                  <div key={s.n} className="border border-slate-800 rounded-lg p-2.5 bg-slate-900/50 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <div className="flex items-center gap-2">
                        <span className="font-black text-amber-300">Escena {s.n}</span>
                        {draft.riskyFirst === s.n && (
                          <span className="px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-rose-200 text-[10px] font-bold">
                            Más arriesgada · va primero
                          </span>
                        )}
                        <label className="flex items-center gap-1 text-slate-300">
                          <input
                            type="checkbox"
                            checked={s.hasPeople}
                            onChange={(e) => updateScene(idx, { hasPeople: e.target.checked })}
                          />
                          Con personas
                        </label>
                      </div>
                      <div className="flex items-center gap-2 text-[10px]">
                        <span>{st?.hasImage ? '🖼️ Imagen OK' : '⏳ Sin imagen'}</span>
                        <span className={st?.hasVideo ? (st.valid ? 'text-emerald-300' : 'text-rose-300') : 'text-slate-400'}>
                          {st?.hasVideo
                            ? `${st.probe.width}x${st.probe.height} · ${st.probe.seconds.toFixed(1)}s${st.probe.hasAudio ? ' · 🔊' : ' · mudo'}`
                            : 'Sin clip'}
                        </span>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
                      <textarea
                        rows={2}
                        value={s.image}
                        onChange={(e) => updateScene(idx, { image: e.target.value })}
                        placeholder="Imagen inicial (inglés, 9:16, altura de ojos)"
                        className="bg-slate-950 border border-slate-800 rounded px-2 py-1 text-[11px] text-slate-100"
                      />
                      <textarea
                        rows={2}
                        value={s.motion}
                        onChange={(e) => updateScene(idx, { motion: e.target.value })}
                        placeholder="Movimiento lento contemplativo (inglés, sin habla)"
                        className="bg-slate-950 border border-slate-800 rounded px-2 py-1 text-[11px] text-slate-100"
                      />
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
                      <input
                        value={s.interaction}
                        onChange={(e) => updateScene(idx, { interaction: e.target.value })}
                        placeholder="Interacción por gestos (o No)"
                        className="bg-slate-950 border border-slate-800 rounded px-2 py-1 text-[11px] text-slate-200"
                      />
                      <input
                        value={s.sound}
                        onChange={(e) => updateScene(idx, { sound: e.target.value })}
                        placeholder="Sonido ambiente del lugar"
                        className="bg-slate-950 border border-slate-800 rounded px-2 py-1 text-[11px] text-slate-200"
                      />
                    </div>
                    {st?.errors?.length ? (
                      <p className="text-[10px] text-rose-300">⚠️ {st.errors.join(' ')}</p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <p className="text-xs text-slate-400">Aún no hay receta para este documental. Pulsa «Pedir receta a Gemini».</p>
        )}
      </section>

      {/* 2 & 3. Imágenes iniciales + revisión conjunta */}
      {data?.recipe && (
        <section className="border border-slate-800 rounded-xl p-3 bg-slate-950/60 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-black text-amber-200">2. Imágenes iniciales y 3. Revisión de las {activeSceneCount} juntas</span>
            <div className="flex flex-wrap items-center gap-2">
              {jobRunning ? (
                <button
                  type="button"
                  onClick={() => void triggerAction('stop', '/scenes/stop', {}, 'Parando…')}
                  className="px-3 py-1 rounded-lg bg-rose-600 text-white text-xs font-bold cursor-pointer"
                >
                  Parar
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={busy !== '' || dirty}
                    onClick={() => void triggerAction('img-gen', '/images/generate', { engine }, 'Creando imágenes iniciales (0 cr)…')}
                    className="px-3 py-1 rounded-lg bg-emerald-600/20 border border-emerald-500/40 text-emerald-200 text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    🖼️ Crear {activeSceneCount} imágenes (9:16 · 0 cr)
                  </button>
                  <button
                    type="button"
                    disabled={busy !== '' || !data.allImagesReady || dirty}
                    onClick={() => void triggerAction('img-rev', '/images/review-group', {}, 'Revisión conjunta completada.')}
                    className="px-3 py-1 rounded-lg bg-sky-600/20 border border-sky-500/40 text-sky-200 text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    {busy === 'img-rev' ? `Revisando ${activeSceneCount} juntas…` : `🔎 Revisar las ${activeSceneCount} imágenes juntas`}
                  </button>
                </>
              )}
            </div>
          </div>

          {data.job && (
            <p className={`text-[11px] ${data.job.status === 'error' ? 'text-rose-300' : data.job.status === 'running' ? 'text-amber-200' : 'text-emerald-300'}`}>
              {data.job.status === 'error' ? `⚠️ ${data.job.error || data.job.step}` : `${data.job.step}${data.job.status === 'running' ? ` · ${data.job.pct}%` : ''}`}
            </p>
          )}

          <div className={`grid grid-cols-2 sm:grid-cols-4 ${activeSceneCount > 7 ? 'md:grid-cols-6' : 'md:grid-cols-7'} gap-2`}>
            {data.scenesStatus.map((s) => (
              <div key={s.n} className="rounded-lg border border-slate-800 bg-slate-900 overflow-hidden text-center">
                {s.hasImage && s.imageFile ? (
                  <img
                    src={mediaUrl(api, docId, s.imageFile, s.imageMark.slice(0, 10))}
                    alt={`Escena ${s.n}`}
                    className="w-full aspect-[9/16] object-cover"
                  />
                ) : (
                  <div className="w-full aspect-[9/16] flex items-center justify-center text-[10px] text-slate-500">
                    Sin img {s.n}
                  </div>
                )}
                <div className="text-[10px] py-0.5 text-slate-300">#{s.n}</div>
              </div>
            ))}
          </div>

          {data.groupReview && (
            <div
              className={`rounded-lg p-2 border text-[11px] ${
                data.groupReviewValid
                  ? data.groupReview.verdict === 'ok'
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                    : 'bg-amber-500/10 border-amber-500/30 text-amber-200'
                  : 'bg-rose-500/10 border-rose-500/30 text-rose-200'
              }`}
            >
              <b>{data.groupReviewValid ? `Revisión conjunta: ${data.groupReview.verdict.toUpperCase()}` : 'Revisión conjunta caducada o rechazada'}:</b>{' '}
              {data.groupReview.summary}
              {data.groupReview.inconsistentScenes.length > 0 && (
                <span> (Inconsistentes: {data.groupReview.inconsistentScenes.join(', ')})</span>
              )}
            </div>
          )}
        </section>
      )}

      {/* 4. Animar & 5. Montaje sin voz */}
      {data?.recipe && (
        <section className="border border-slate-800 rounded-xl p-3 bg-slate-950/60 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-black text-amber-200">4. Animar ({activeSceneSec} s · 9:16) y 5. Montaje sin voz</span>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={engine}
                onChange={(e) => setEngine(e.target.value === 'FLOW' ? 'FLOW' : e.target.value === 'GEMINI' ? 'GEMINI' : 'VIDS')}
                className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-white"
              >
                <option value="VIDS">Vids (9:16 · {activeSceneSec} s · 0 cr)</option>
                <option value="FLOW">Flow (9:16 · {activeSceneSec} s · 0 cr)</option>
                <option value="GEMINI">Gemini (9:16 · {activeSceneSec} s · 0 cr)</option>
              </select>
              <button
                type="button"
                disabled={busy !== '' || jobRunning || !data.groupReviewValid || dirty}
                onClick={() => void triggerAction('vid-gen', '/scenes/generate', { engine }, 'Animando escenas (más arriesgada primero)…')}
                className="px-3 py-1.5 rounded-lg bg-amber-500/20 border border-amber-500/40 text-amber-200 text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                🎞️ Animar {activeSceneCount} escenas
              </button>
              <button
                type="button"
                disabled={busy !== '' || jobRunning || !data.allVideosReady || !data.groupReviewValid}
                onClick={() => void triggerAction('clip-rev', '/scenes/review', {}, '✅ Audio y contenido de las escenas revisados.')}
                className="px-3 py-1.5 rounded-lg bg-sky-600/20 border border-sky-500/40 text-sky-200 text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {busy === 'clip-rev' ? 'Revisando clips…' : `🎧 Revisar audio y texto (${activeSceneCount})`}
              </button>
              <button
                type="button"
                disabled={busy !== '' || jobRunning || !data.allClipsApproved}
                onClick={() => void triggerAction('render', '/render', {}, '✅ Video POV Contemplativo montado.')}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black cursor-pointer disabled:opacity-50"
              >
                {busy === 'render' ? 'Montando…' : '🎬 Montar video final'}
              </button>
            </div>
          </div>

          {latestRender && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-start">
              <video
                key={latestRender.fileName}
                controls
                playsInline
                src={mediaUrl(api, docId, latestRender.fileName, latestRender.renderedAt)}
                className="w-full max-w-[260px] rounded-xl border border-slate-700 bg-black aspect-[9/16]"
              />
              <div className="space-y-2 text-[11px] text-slate-300">
                <p>
                  Última versión: <b className="text-amber-300">{latestRender.fileName}</b> ({latestRender.width}x{latestRender.height} · {latestRender.durationSec.toFixed(1)} s · {latestRender.audioStream ? 'audio ambiente' : 'sin audio'})
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy !== ''}
                    onClick={() => void triggerAction('rev-tech', '/review/technical', {}, 'En cola de revisión técnica Gemini.')}
                    className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 font-bold cursor-pointer disabled:opacity-50"
                  >
                    🔎 Revisión técnica Gemini
                  </button>
                  <button
                    type="button"
                    disabled={busy !== ''}
                    onClick={() => void triggerAction('rev-view', '/review/viewer', {}, 'En cola de revisión como espectador.')}
                    className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 font-bold cursor-pointer disabled:opacity-50"
                  >
                    👤 Revisión como espectador
                  </button>
                  <button
                    type="button"
                    disabled={!data.colaSummary}
                    onClick={() => void copyCola()}
                    className="px-2.5 py-1 rounded-lg bg-amber-500/20 border border-amber-500/40 text-amber-200 font-bold cursor-pointer disabled:opacity-50"
                  >
                    {copied ? '✅ Copiado' : '📋 Copiar para Cola de Videos'}
                  </button>
                </div>
                {data.reviews.technical?.result ? (
                  <p className="text-[11px] text-emerald-200">
                    Técnica: <b>{data.reviews.technical.result.score ?? 's/n'}/10</b> ({data.reviews.technical.result.verdict || 'pendiente'}) — {data.reviews.technical.result.summary}
                  </p>
                ) : data.reviews.technical?.staleResult ? (
                  <p className="text-[11px] text-amber-200">
                    Técnica: revisión anterior (otra versión de video) — vuelve a revisar esta versión.
                  </p>
                ) : null}
                {data.reviews.viewer?.result ? (
                  <p className="text-[11px] text-sky-200">
                    Espectador: <b>{data.reviews.viewer.result.score ?? 's/n'}/10</b> — {data.reviews.viewer.result.about}
                  </p>
                ) : data.reviews.viewer?.staleResult ? (
                  <p className="text-[11px] text-amber-200">
                    Espectador: opinión anterior (otra versión de video) — vuelve a revisar esta versión.
                  </p>
                ) : null}
                <p className="text-[10px] text-slate-500">Solo se publica con el OK de Raydel.</p>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
