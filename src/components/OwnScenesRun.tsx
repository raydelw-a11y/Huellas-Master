import React, { useEffect, useRef, useState } from 'react';
import { ViewerReviewCard } from './ViewerReviewCard';

export interface OwnScenesState {
  scenesJob?: { status: 'running' | 'done' | 'error'; step: string; pct: number; error?: string } | null;
  pending?: number[];
  reviews?: Record<string, { verdict: 'ok' | 'warn' | 'bad'; summary: string; mark?: string }>;
}
export const sceneIcon = (review?: { verdict: string }): string => (!review ? '🔎' : review.verdict === 'ok' ? '✅' : review.verdict === 'warn' ? '⚠️' : '❌');

/**
 * The new scenes of a short, made and reviewed by the page (12/28/2026): each one's picture and video in Gemini or
 * Vids, which cost nothing, looked at by Gemini before and after. Nothing is made without pressing a button.
 */
export function OwnScenesRun(props: {
  target: { docId: string; slot?: number; clipId?: string };
  recipeVersion?: number;
  scenes: number[];
  missing: number[];
  state: OwnScenesState;
  api: (path: string) => string;
  notify: (text: string) => void;
  reload: () => unknown;
}) {
  const [engine, setEngine] = useState<'FLOW' | 'GEMINI' | 'VIDS'>('FLOW');
  const [busy, setBusy] = useState(false);
  const { state, missing } = props;
  const job = state.scenesJob || null;
  const running = job?.status === 'running';
  const reload = useRef(props.reload);
  reload.current = props.reload;
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void reload.current(), 5000);
    return () => window.clearInterval(timer);
  }, [running]);
  const here = props.scenes.filter((n) => !missing.includes(n));
  const pending = state.pending || [];
  const blind = [...new Set([...here.filter((n) => !state.reviews?.[n]), ...pending])];
  const bad = here.filter((n) => state.reviews?.[n]?.verdict === 'bad');
  const send = async (action: 'run' | 'stop', body: Record<string, unknown> = {}) => {
    if (busy) return;
    setBusy(true);
    try {
      const versionField = action === 'run' && props.recipeVersion !== undefined ? { baseAt: props.recipeVersion } : {};
      const resp = await fetch(props.api(`/api/viral-clips/scenes/${action}`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...props.target, ...versionField, ...body }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) props.notify(`⚠️ ${data.error || 'La Mac no pudo hacerlo.'}`);
    } catch {
      props.notify('⚠️ No se pudo conectar con la Mac.');
    } finally {
      setBusy(false);
      void reload.current();
    }
  };
  const button = 'px-2.5 py-1 rounded-lg border text-[11px] font-bold disabled:opacity-50';
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5 flex-wrap">
        {running ? (
          <button type="button" disabled={busy} onClick={() => void send('stop')} className={`${button} bg-slate-900 border-slate-700 text-slate-200`}>
            Parar las escenas
          </button>
        ) : (
          <>
            {missing.length > 0 && (
              <button type="button" disabled={busy} onClick={() => void send('run', { engine })} className={`${button} bg-emerald-500/15 border-emerald-500/40 text-emerald-200`}>
                ✨ Crear {missing.length === 1 ? 'la escena que falta' : `las ${missing.length} que faltan`}
              </button>
            )}
            {bad.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const expectedMarks = Object.fromEntries(bad.map((n) => [String(n), state.reviews?.[n]?.mark || '']));
                  void send('run', { engine, only: bad, onlyIfBad: true, expectedMarks });
                }}
                className={`${button} bg-rose-500/10 border-rose-500/40 text-rose-200`}
              >
                🔁 Rehacer {bad.length === 1 ? `la ${bad[0]}` : `las ${bad.length} con fallo`}
              </button>
            )}
            {blind.length > 0 && (
              <button type="button" disabled={busy} onClick={() => void send('run', { what: 'review' })} className={`${button} bg-slate-900 border-slate-700 text-slate-200`}>
                🔎 Revisar con Gemini ({blind.length})
              </button>
            )}
            {(missing.length > 0 || bad.length > 0) && (
              <label className="text-[10px] text-slate-400 flex items-center gap-1">
                Sin personas en
                <select value={engine} onChange={(e) => setEngine(e.target.value === 'VIDS' ? 'VIDS' : e.target.value === 'GEMINI' ? 'GEMINI' : 'FLOW')} className="bg-slate-950 border border-slate-700 rounded px-1 py-0.5 text-slate-200">
                  <option value="FLOW">Flow (9:16 · 0 cr)</option>
                  <option value="GEMINI">Gemini (9:16)</option>
                  <option value="VIDS">Vids (16:9 reserva)</option>
                </select>
                · con personas, primero Vids. Gratis.
              </label>
            )}
          </>
        )}
      </div>
      {running && <p className="text-[11px] text-amber-200">{`${job?.step || ''} · ${job?.pct || 0}%`}</p>}
      {job && !running && (job.status === 'error' || /avisos/.test(job.step)) && <p className="text-[11px] text-rose-200 break-words">⚠️ {job.error || job.step}</p>}
      {bad.map((n) => (
        <p key={n} className="text-[11px] text-rose-200">
          ❌ Escena {n}: {state.reviews?.[n]?.summary}
        </p>
      ))}
    </div>
  );
}

export interface ShortChecksState {
  script: { running: boolean; error: string; result: { verdict: 'ok' | 'warn' | 'bad'; summary: string; notes: string[] } | null } | null;
  video: {
    running: boolean;
    result: { status: string; error: string; verdict: string; score: number | null; summary: string; failures: Array<{ at: string; type: string; sees: string }> } | null;
  } | null;
}

/** Gemini on the script, before the voice, and on the finished video (12/28/2026). */
export function ShortChecks(props: {
  target: { docId: string; slot?: number; clipId?: string };
  state?: ShortChecksState | null;
  api: (path: string) => string;
  notify: (text: string) => void;
  reload: () => unknown;
}) {
  const [busy, setBusy] = useState(false);
  const script = props.state?.script || null;
  const video = props.state?.video || null;
  const running = Boolean(script?.running || video?.running);
  const reload = useRef(props.reload);
  reload.current = props.reload;
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void reload.current(), 5000);
    return () => window.clearInterval(timer);
  }, [running]);
  if (!script && !video) return null;
  const ask = async (what: 'script' | 'video') => {
    if (busy) return;
    setBusy(true);
    try {
      const resp = await fetch(props.api(`/api/viral-clips/checks/${what}`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(props.target),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) props.notify(`⚠️ ${data.error || 'La Mac no pudo pedirlo.'}`);
    } catch {
      props.notify('⚠️ No se pudo conectar con la Mac.');
    } finally {
      setBusy(false);
      void reload.current();
    }
  };
  const button = 'px-2.5 py-1 rounded-lg border text-[11px] font-bold disabled:opacity-50 bg-slate-900 border-slate-700 text-slate-200';
  const seen = video?.result?.status === 'done' ? video.result : null;
  const videoIcon = seen?.verdict === 'publicar' ? '✅' : seen?.verdict === 'rehacer' ? '❌' : '⚠️';
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5 flex-wrap">
        {script && (
          <button type="button" disabled={busy || script.running} onClick={() => void ask('script')} className={button}>
            {script.running ? '⏳ Gemini lee el guion…' : `🔎 Revisar el guion${script.result ? ' otra vez' : ''}`}
          </button>
        )}
        {video && (
          <button type="button" disabled={busy || video.running} onClick={() => void ask('video')} className={button}>
            {video.running ? '⏳ Gemini mira el video…' : `🔎 Revisar el video${seen ? ' otra vez' : ''}`}
          </button>
        )}
      </div>
      {script?.result && (
        <p className="text-[11px] text-slate-300 break-words">
          {sceneIcon(script.result)} {script.error ? 'Último veredicto anterior del guion' : 'Guion'}: {script.result.summary || 'revisado'}
        </p>
      )}
      {(script?.result?.notes || []).map((n, k) => (
        <p key={k} className="text-[10px] text-slate-400 break-words">
          {n}
        </p>
      ))}
      {script?.error && (
        <p className="text-[11px] text-rose-200 break-words">
          ⚠️ {script.result ? 'Último intento fallido (no sustituye el anterior): ' : ''}{script.error}
        </p>
      )}
      {seen && (
        <p className="text-[11px] text-slate-300 break-words">
          {videoIcon} Video{seen.score !== null ? ` (${seen.score} de 10)` : ''}: {seen.summary}
        </p>
      )}
      {(seen?.failures || []).map((f, k) => (
        <p key={k} className="text-[10px] text-slate-400 break-words">
          {f.at} · {f.type}: {f.sees}
        </p>
      ))}
      {video?.result && !seen && <p className="text-[11px] text-rose-200 break-words">⚠️ El video no se pudo revisar: {video.result.error}</p>}
      {video && !video.running && !video.result && <p className="text-[11px] text-amber-200">Gemini todavía no ha visto este video terminado.</p>}
      {video && (
        <div className="pt-1">
          <ViewerReviewCard
            kind={props.target.slot ? 'trailer' : 'viral'}
            docId={props.target.docId}
            pieceId={
              props.target.slot
                ? `${props.target.docId.replace(/[^a-zA-Z0-9_-]/g, '_')}${props.target.slot > 1 ? `_${props.target.slot}` : ''}`
                : props.target.clipId
            }
            api={props.api}
            notify={props.notify}
            compact
            showDocToggle
          />
        </div>
      )}
    </div>
  );
}
