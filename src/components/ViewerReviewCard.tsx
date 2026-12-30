import React, { useCallback, useEffect, useRef, useState } from 'react';

export type ViewerReviewKind = 'documental' | 'viral' | 'trailer' | 'dyk' | 'format_explorer';

interface ViewerReviewSnapshotUI {
  round: number;
  at?: number;
  atText: string;
  file: string;
  fileSha256: string;
  score: number | null;
  about: string;
  boredAt: string;
  wouldWatchFull: boolean | null;
  watchFullReason: string;
  unclear: string;
  wantedMore: string;
  wouldShare: boolean | null;
  shareReason: string;
}

interface ViewerReviewComparisonUI {
  prevRound: number;
  currRound: number;
  scoreDelta: number | null;
  sameVideo: boolean;
  watchFullChanged: 'improved' | 'regressed' | 'unchanged' | 'unknown';
  shareChanged: 'improved' | 'regressed' | 'unchanged' | 'unknown';
  boredChanged: boolean;
}

interface ViewerReviewResultUI {
  status: 'done' | 'failed' | 'limit';
  error: string;
  atText: string;
  score: number | null;
  about: string;
  boredAt: string;
  wouldWatchFull: boolean | null;
  watchFullReason: string;
  unclear: string;
  wantedMore: string;
  wouldShare: boolean | null;
  shareReason: string;
  answer: string;
  colaSummary: string;
  chunksCount: number;
  complete: boolean;
  round?: number;
  previousReview?: ViewerReviewSnapshotUI | null;
  lastAttempt?: { atText: string; status: 'failed' | 'limit'; error: string };
}

interface ViewerReviewStatusUI {
  enabledForDoc: boolean;
  hasVideo: boolean;
  unavailableReason: string;
  running: boolean;
  position: number;
  step: string;
  waitingFor: string;
  result: ViewerReviewResultUI | null;
  versions: ViewerReviewSnapshotUI[];
  comparison: ViewerReviewComparisonUI | null;
  matchesCurrentVideo: boolean;
  colaSummary: string;
}

export interface ViewerReviewCardProps {
  kind: ViewerReviewKind;
  docId?: string;
  pieceId?: string;
  runId?: string;
  fileName?: string;
  title?: string;
  api: (path: string) => string;
  buildHeaders?: () => Record<string, string>;
  showDocToggle?: boolean;
  compact?: boolean;
  disabledReason?: string;
  notify?: (msg: string) => void;
}

export function ViewerReviewCard(props: ViewerReviewCardProps): React.ReactElement {
  const { kind, docId = '', pieceId = '', runId = '', fileName = '', title = '', api, buildHeaders } = props;
  const [status, setStatus] = useState<ViewerReviewStatusUI | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showFull, setShowFull] = useState(false);
  const [showVersions, setShowVersions] = useState(false);
  const [copied, setCopied] = useState(false);
  const alive = useRef(true);
  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const identityRef = useRef('');

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const headers = useCallback(
    (json = false): Record<string, string> => ({
      ...(json ? { 'Content-Type': 'application/json' } : {}),
      ...(buildHeaders ? buildHeaders() : {}),
    }),
    [buildHeaders]
  );

  const query = useCallback(() => {
    const sp = new URLSearchParams({ kind });
    if (docId) sp.set('docId', docId);
    if (pieceId) sp.set('pieceId', pieceId);
    if (runId) sp.set('runId', runId);
    if (fileName) sp.set('fileName', fileName);
    return sp.toString();
  }, [kind, docId, pieceId, runId, fileName]);

  const currentIdentity = query();
  identityRef.current = currentIdentity;

  const load = useCallback(async (expectedIdentity?: string) => {
    const qStr = expectedIdentity ?? identityRef.current;
    if (expectedIdentity && identityRef.current !== expectedIdentity) return;
    const reqId = (reqIdRef.current += 1);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const resp = await fetch(api(`/api/viewer-review/status?${qStr}`), {
        headers: headers(false),
        cache: 'no-store',
        signal: controller.signal,
      });
      const data = await resp.json().catch(() => null);
      if (!alive.current || reqId !== reqIdRef.current || identityRef.current !== qStr) return;
      if (!resp.ok || !data?.ok) {
        if (resp.status === 401) setError('Sesión no autorizada para consultar la opinión de espectador.');
        return;
      }
      setStatus({
        enabledForDoc: data.enabledForDoc !== false,
        hasVideo: Boolean(data.hasVideo),
        unavailableReason: String(data.unavailableReason || ''),
        running: Boolean(data.running),
        position: Number(data.position) || 0,
        step: String(data.step || ''),
        waitingFor: String(data.waitingFor || ''),
        result: data.result || null,
        versions: Array.isArray(data.versions) ? data.versions : [],
        comparison: data.comparison || null,
        matchesCurrentVideo: Boolean(data.matchesCurrentVideo),
        colaSummary: String(data.colaSummary || ''),
      });
    } catch {}
  }, [api, headers]);

  useEffect(() => {
    reqIdRef.current += 1;
    abortRef.current?.abort();
    setError('');
    setBusy(false);
    setShowFull(false);
    setShowVersions(false);
    setCopied(false);
    setStatus(null);
    void load(currentIdentity);
  }, [currentIdentity, load]);

  const inFlight = Boolean(status && (status.running || status.position > 0));
  useEffect(() => {
    if (!inFlight) return;
    const id = window.setInterval(() => void load(currentIdentity), 5000);
    return () => window.clearInterval(id);
  }, [inFlight, currentIdentity, load]);

  const run = async () => {
    const opIdentity = identityRef.current;
    setError('');
    setBusy(true);
    try {
      const resp = await fetch(api('/api/viewer-review/run'), {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify({
          kind,
          ...(docId ? { docId } : {}),
          ...(pieceId ? { pieceId } : {}),
          ...(runId ? { runId } : {}),
          ...(fileName ? { fileName } : {}),
          ...(title ? { title } : {}),
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!alive.current || identityRef.current !== opIdentity) return;
      if (!resp.ok || !data?.ok) {
        const msg = String(data?.error || 'No se pudo pedir la opinión como espectador.');
        setError(msg);
        props.notify?.(`⚠️ ${msg}`);
      } else {
        props.notify?.('👁️ Revisión como espectador en marcha (chat limpio en Gemini).');
      }
    } catch {
      if (alive.current && identityRef.current === opIdentity) setError('No se pudo conectar con la Mac.');
    } finally {
      if (alive.current && identityRef.current === opIdentity) {
        setBusy(false);
        void load(opIdentity);
      }
    }
  };

  const cancel = async () => {
    const opIdentity = identityRef.current;
    setBusy(true);
    try {
      await fetch(api('/api/viewer-review/cancel'), {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify({
          kind,
          ...(docId ? { docId } : {}),
          ...(pieceId ? { pieceId } : {}),
          ...(runId ? { runId } : {}),
          ...(fileName ? { fileName } : {}),
        }),
      });
    } catch {}
    finally {
      if (alive.current && identityRef.current === opIdentity) {
        setBusy(false);
        void load(opIdentity);
      }
    }
  };

  const toggleDoc = async (enabled: boolean) => {
    if (!docId) return;
    const opIdentity = identityRef.current;
    setError('');
    try {
      const resp = await fetch(api('/api/viewer-review/config'), {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify({ docId, docEnabled: enabled }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!alive.current || identityRef.current !== opIdentity) return;
      if (!resp.ok || !data?.ok) setError(String(data?.error || 'No se pudo guardar el interruptor.'));
      else void load(opIdentity);
    } catch {
      if (alive.current && identityRef.current === opIdentity) setError('No se pudo conectar con la Mac.');
    }
  };

  const copyForCola = async () => {
    if (!status?.matchesCurrentVideo || !status?.result?.complete || status.result.status !== 'done') return;
    const text = status.colaSummary || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      props.notify?.('📋 Resumen copiado para la cola de videos.');
      window.setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  const res = status?.result || null;
  const done = res?.status === 'done' ? res : null;
  const prevDone = done?.previousReview || null;
  const prevRoundNum = prevDone?.round && prevDone.round > 0 ? prevDone.round : 1;
  const cmp = status?.comparison || null;
  const roundNum = done?.round || 1;
  const nextRoundNum = done ? roundNum + 1 : 1;
  const versions = status?.versions || [];
  const enabled = status ? status.enabledForDoc : true;
  const blockedReason =
    props.disabledReason ||
    (!enabled ? 'Desactivada para este documental' : status && !status.hasVideo ? status.unavailableReason : '');
  const scoreClass =
    done?.score !== null && done?.score !== undefined
      ? done.score >= 8
        ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-200'
        : done.score >= 6
          ? 'bg-amber-500/20 border-amber-500/40 text-amber-100'
          : 'bg-rose-500/20 border-rose-500/40 text-rose-200'
      : 'bg-slate-800 border-slate-700 text-slate-300';
  const deltaText =
    cmp?.scoreDelta !== null && cmp?.scoreDelta !== undefined
      ? cmp.scoreDelta > 0
        ? `+${cmp.scoreDelta}`
        : cmp.scoreDelta < 0
          ? `${cmp.scoreDelta}`
          : '='
      : '';
  const deltaClass =
    cmp?.scoreDelta !== null && cmp?.scoreDelta !== undefined
      ? cmp.scoreDelta > 0
        ? 'text-emerald-300'
        : cmp.scoreDelta < 0
          ? 'text-rose-300'
          : 'text-slate-300'
      : 'text-slate-300';
  const yesNo = (v: boolean | null | undefined) => (v === null || v === undefined ? '—' : v ? 'Sí' : 'No');

  return (
    <div
      className={`rounded-xl border border-indigo-500/30 bg-indigo-950/20 text-slate-100 ${
        props.compact ? 'p-2 text-[11px] space-y-1.5' : 'p-3 text-xs space-y-2'
      }`}
      data-viewer-review-card={kind}
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="font-black text-indigo-200">👁️ Revisión como espectador (chat limpio)</span>
          {done && (
            <span className="px-1.5 py-0.5 rounded border border-indigo-400/40 bg-indigo-900/40 text-indigo-200 text-[10px] font-bold">
              Ronda #{roundNum}
            </span>
          )}
          {done?.score !== null && done?.score !== undefined && (
            <span className={`px-1.5 py-0.5 rounded border text-[10px] font-black ${scoreClass}`}>
              {done.score}/10
              {deltaText ? <span className={`ml-1 ${deltaClass}`}>({deltaText})</span> : null}
            </span>
          )}
          {done && (
            <span
              className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${
                status?.matchesCurrentVideo
                  ? 'border-emerald-500/40 text-emerald-200 bg-emerald-950/40'
                  : 'border-amber-500/40 text-amber-200 bg-amber-950/40'
              }`}
            >
              {status?.matchesCurrentVideo ? 'Video actual' : 'Video anterior'}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {props.showDocToggle && docId && (
            <label className="flex items-center gap-1 text-[10px] text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => void toggleDoc(e.target.checked)}
              />
              Activa en este doc
            </label>
          )}
          {inFlight ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void cancel()}
              className="px-2.5 py-1 rounded-lg bg-rose-700 hover:bg-rose-600 text-[11px] font-bold disabled:opacity-50"
            >
              Cancelar
            </button>
          ) : (
            <button
              type="button"
              disabled={busy || Boolean(blockedReason)}
              title={blockedReason || 'Abre otro chat nuevo en Gemini sin saber nada del anterior ni de los arreglos'}
              onClick={() => void run()}
              className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-[11px] font-bold disabled:opacity-45"
            >
              {done
                ? !status?.matchesCurrentVideo
                  ? `Pedir espectador #${nextRoundNum} (video nuevo)`
                  : `Pedir espectador #${nextRoundNum} (chat nuevo)`
                : 'Pedir opinión de espectador'}
            </button>
          )}
        </div>
      </div>

      {inFlight && (
        <div className="text-[11px] text-indigo-200">
          ⏳ {status?.position && status.position > 0 ? `En cola (#${status.position})` : status?.step === 'esperando' ? `Esperando (${status.waitingFor || 'Gemini libre'})` : status?.step === 'preparando' ? 'Preparando copia para ver…' : 'Gemini está viendo el video como espectador…'}
        </div>
      )}

      {!inFlight && blockedReason && !done && (
        <div className="text-[10px] text-slate-400">{blockedReason}</div>
      )}

      {(error || (res && res.status !== 'done')) && (
        <div className="text-[11px] text-rose-200 break-words">⚠️ {error || res?.error}</div>
      )}

      {done && res?.lastAttempt && (
        <div className="text-[10px] text-amber-200 break-words">
          ⚠️ Último intento fallido ({res.lastAttempt.atText}): {res.lastAttempt.error} (se conserva la revisión válida anterior).
        </div>
      )}

      {done && (
        <div className="space-y-1 text-[11px] text-slate-200">
          {!status?.matchesCurrentVideo && (
            <div className="text-[10px] text-amber-200">
              ⚠️ Esta opinión corresponde a un video anterior. Vuelve a pedirla para el video actual antes de enviarla a la cola.
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-1 bg-slate-950/60 border border-slate-800/80 rounded-lg p-2">
            <div><span className="text-slate-400 font-bold">¿De qué trata?:</span> {done.about || '—'}</div>
            <div><span className="text-slate-400 font-bold">¿Dónde se aburrió?:</span> {done.boredAt || 'Ninguno'}</div>
            <div>
              <span className="text-slate-400 font-bold">¿Lo vería completo?:</span>{' '}
              {done.wouldWatchFull === null ? '—' : done.wouldWatchFull ? 'Sí' : 'No'}
              {done.watchFullReason ? ` — ${done.watchFullReason}` : ''}
            </div>
            <div>
              <span className="text-slate-400 font-bold">¿Lo compartiría?:</span>{' '}
              {done.wouldShare === null ? '—' : done.wouldShare ? 'Sí' : 'No'}
              {done.shareReason ? ` — ${done.shareReason}` : ''}
            </div>
            <div><span className="text-slate-400 font-bold">¿Qué no entendió?:</span> {done.unclear || 'Todo claro'}</div>
            <div><span className="text-slate-400 font-bold">¿Qué le faltó ver?:</span> {done.wantedMore || '—'}</div>
          </div>
          {prevDone && (
            <div className="bg-slate-900/70 border border-indigo-500/30 rounded-lg p-2 space-y-1">
              <div className="flex items-center justify-between gap-2 flex-wrap text-[10px]">
                <span className="font-black text-indigo-200">
                  Comparación: Ronda #{prevRoundNum} ({cmp?.sameVideo ? 'misma versión' : 'versión anterior'}) → Ronda #{roundNum} (nueva)
                </span>
                {cmp?.scoreDelta !== null && cmp?.scoreDelta !== undefined && (
                  <span className={`font-black ${deltaClass}`}>
                    Nota: {prevDone.score ?? '—'}/10 → {done.score ?? '—'}/10 ({deltaText})
                  </span>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[10px] text-slate-300">
                <div className="bg-slate-950/60 border border-slate-800/80 rounded p-1.5 space-y-0.5">
                  <div className="font-bold text-slate-400">Antes (Ronda #{prevRoundNum} · {prevDone.atText})</div>
                  <div>Nota: {prevDone.score ?? '—'}/10 · Completo: {yesNo(prevDone.wouldWatchFull)} · Comparte: {yesNo(prevDone.wouldShare)}</div>
                  <div>Aburrimiento: {prevDone.boredAt || 'Ninguno'}</div>
                  <div>Confuso: {prevDone.unclear || 'Todo claro'}</div>
                  <div>Faltó: {prevDone.wantedMore || '—'}</div>
                </div>
                <div className="bg-slate-950/60 border border-emerald-500/20 rounded p-1.5 space-y-0.5">
                  <div className="font-bold text-emerald-300">Ahora (Ronda #{roundNum} · {done.atText})</div>
                  <div>Nota: {done.score ?? '—'}/10 · Completo: {yesNo(done.wouldWatchFull)} · Comparte: {yesNo(done.wouldShare)}</div>
                  <div>Aburrimiento: {done.boredAt || 'Ninguno'}</div>
                  <div>Confuso: {done.unclear || 'Todo claro'}</div>
                  <div>Faltó: {done.wantedMore || '—'}</div>
                </div>
              </div>
            </div>
          )}
          <div className="flex items-center gap-2 flex-wrap pt-0.5">
            {done.complete && status?.matchesCurrentVideo && status?.colaSummary && (
              <button
                type="button"
                onClick={() => void copyForCola()}
                className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10px] font-bold text-slate-200"
              >
                {copied ? '✅ Copiado' : '📋 Copiar para cola-videos'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowFull((v) => !v)}
              className="px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[10px] text-slate-300"
            >
              {showFull ? 'Ocultar opinión completa' : 'Ver opinión completa'}
            </button>
            {versions.length > 1 && (
              <button
                type="button"
                onClick={() => setShowVersions((v) => !v)}
                className="px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[10px] text-indigo-200"
              >
                {showVersions ? 'Ocultar historial' : `Historial de opiniones (${versions.length})`}
              </button>
            )}
            <span className="text-[10px] text-slate-500">
              {done.atText}{done.chunksCount > 1 ? ` · ${done.chunksCount} tramos` : ''}
            </span>
          </div>
          {showVersions && versions.length > 1 && (
            <div className="space-y-1 bg-slate-950/80 border border-slate-800 rounded-lg p-2 text-[10px]">
              {versions.map((v, idx) => (
                <div key={`${v.round}-${v.fileSha256}-${v.at}-${idx}`} className="border-b border-slate-800/70 last:border-b-0 pb-1 last:pb-0 text-slate-300">
                  <span className="font-bold text-indigo-200">Ronda #{v.round}</span> · {v.score ?? '—'}/10 · Completo: {yesNo(v.wouldWatchFull)} · Comparte: {yesNo(v.wouldShare)} · {v.atText}
                  <div className="text-slate-400">Aburrimiento: {v.boredAt || 'Ninguno'} · Faltó: {v.wantedMore || '—'}</div>
                </div>
              ))}
            </div>
          )}
          {showFull && (
            <pre className="whitespace-pre-wrap bg-slate-950 border border-slate-800 rounded-lg p-2 text-[10px] text-slate-300 font-sans max-h-56 overflow-y-auto">
              {done.answer}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
export default ViewerReviewCard;
