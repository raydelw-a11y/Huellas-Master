import React, { useEffect, useRef, useState } from 'react';

export interface OwnScenesState {
  scenesJob?: { status: 'running' | 'done' | 'error'; step: string; pct: number; error?: string } | null;
  reviews?: Record<string, { verdict: 'ok' | 'warn' | 'bad'; summary: string }>;
}
export const sceneIcon = (review?: { verdict: string }): string => (!review ? '🔎' : review.verdict === 'ok' ? '✅' : review.verdict === 'warn' ? '⚠️' : '❌');

/**
 * The new scenes of a short, made and reviewed by the page (12/28/2026): each one's picture and video in Gemini or
 * Vids, which cost nothing, looked at by Gemini before and after. Nothing is made without pressing a button.
 */
export function OwnScenesRun(props: {
  target: { docId: string; slot?: number; clipId?: string };
  scenes: number[];
  missing: number[];
  state: OwnScenesState;
  api: (path: string) => string;
  notify: (text: string) => void;
  reload: () => unknown;
}) {
  const [engine, setEngine] = useState<'GEMINI' | 'VIDS'>('GEMINI');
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
  const blind = here.filter((n) => !state.reviews?.[n]);
  const bad = here.filter((n) => state.reviews?.[n]?.verdict === 'bad');
  const send = async (action: 'run' | 'stop', body: Record<string, unknown> = {}) => {
    if (busy) return;
    setBusy(true);
    try {
      const resp = await fetch(props.api(`/api/viral-clips/scenes/${action}`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...props.target, ...body }),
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
              <button type="button" disabled={busy} onClick={() => void send('run', { engine, only: bad })} className={`${button} bg-rose-500/10 border-rose-500/40 text-rose-200`}>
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
                <select value={engine} onChange={(e) => setEngine(e.target.value === 'VIDS' ? 'VIDS' : 'GEMINI')} className="bg-slate-950 border border-slate-700 rounded px-1 py-0.5 text-slate-200">
                  <option value="GEMINI">Gemini</option>
                  <option value="VIDS">Vids</option>
                </select>
                · con personas, siempre Vids. Gratis.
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
