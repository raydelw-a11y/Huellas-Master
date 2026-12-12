import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getMediaBridgeSnapshot,
  getOrderedMediaBridgeBases,
  isLocalMediaRuntimeOrigin,
  withTunnelAccessParam,
} from '../utils/mediaBridge';
import { checkScriptAgainstResearch, type ScriptFactIssue } from '../utils/scriptFactCheck';
import { parseStage1Check, STAGE1_PASO4_RESULT_KEY } from '../utils/stage1Proposals';

// Stage 2 checks (12/11/2026):
//  - ScriptResearchCheck: before recording, the script's years, figures, names and quotes against the research.
//  - VoiceCheckPanel: after recording, the voice against the whole script, word by word (Mac, Vosk), with
//    "Corregir frase" to re-record only the wrong clause (server/voiceCheck.ts).

function serverOrigin(): string {
  if (typeof window === 'undefined' || isLocalMediaRuntimeOrigin()) return '';
  const origin = String(getMediaBridgeSnapshot().activeOrigin || getOrderedMediaBridgeBases()[0] || '').replace(/\/+$/, '');
  return origin && origin !== window.location.origin ? origin : '';
}
const api = (p: string) => `${serverOrigin()}${p}`;

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Clip whose narration holds the word at character offset `offset` of the script. */
function clipAtScriptOffset(script: string, clips: any[] | undefined, offset: number): number | null {
  if (!Array.isArray(clips) || !clips.length) return null;
  const before = script.slice(0, Math.max(0, offset)).replace(/\[[^\]]*\]/g, ' ');
  const pos = before.split(/\s+/).filter(Boolean).length;
  let acc = 0;
  for (const c of clips) {
    const n = String(c?.narrationSegment || '')
      .replace(/\[[^\]]*\]/g, ' ')
      .split(/\s+/)
      .filter(Boolean).length;
    if (!n) continue;
    if (pos < acc + n) return Number(c.clipNumber) || null;
    acc += n;
  }
  return null;
}

const KIND_LABEL: Record<ScriptFactIssue['kind'], string> = {
  year: 'Año',
  number: 'Cifra',
  name: 'Nombre',
  quote: 'Cita',
  flagged: 'Etapa 1',
};

export function ScriptResearchCheck({ doc }: { doc: any }) {
  const script = String(doc?.voiceoverScript || '');
  const research = String(doc?.deepResearchResult || '');
  const paso4 = String(doc?.promptConfig?.[STAGE1_PASO4_RESULT_KEY] || '');
  const result = useMemo(() => {
    if (!script.trim()) return null;
    const check = paso4.trim() ? parseStage1Check(paso4) : null;
    return checkScriptAgainstResearch(script, `${research}\n\n${paso4}`, check);
  }, [script, research, paso4]);
  const storageKey = `huellas:scriptFactOk:${doc?.id || ''}`;
  const [okKeys, setOkKeys] = useState<Record<string, number>>({});
  useEffect(() => {
    try {
      setOkKeys(JSON.parse(localStorage.getItem(storageKey) || '{}') || {});
    } catch {
      setOkKeys({});
    }
  }, [storageKey]);
  const toggleOk = (id: string) => {
    setOkKeys((prev) => {
      const next = { ...prev };
      if (next[id]) delete next[id];
      else next[id] = Date.now();
      try {
        localStorage.setItem(storageKey, JSON.stringify(next));
      } catch {}
      return next;
    });
  };
  if (!result) return null;
  if (result.researchChars < 400) {
    return (
      <div className="rounded-xl border border-slate-700 bg-slate-950/60 px-3 py-2 text-[11px] text-slate-400">
        🔎 Revisión del guion contra la investigación: este documental no tiene investigación guardada (Etapa 1) con la que comparar.
      </div>
    );
  }
  const open = result.issues.filter((i) => !okKeys[i.id]);
  const errors = open.filter((i) => i.severity === 'error');
  const reviews = open.filter((i) => i.severity === 'review');
  const done = result.issues.filter((i) => okKeys[i.id]);
  const c = result.checked;
  return (
    <details
      className={`rounded-xl border px-3 py-2 ${errors.length ? 'border-red-500/50 bg-red-500/5' : reviews.length ? 'border-amber-500/40 bg-amber-500/5' : 'border-emerald-500/40 bg-emerald-500/5'}`}
      open={errors.length > 0}
    >
      <summary className="cursor-pointer text-xs font-bold text-slate-100">
        🔎 Guion contra la investigación:{' '}
        {errors.length === 0 && reviews.length === 0 ? (
          <span className="text-emerald-300">todo lo comprobado está en la investigación ✅</span>
        ) : (
          <>
            {errors.length > 0 && <span className="text-red-300">❌ {errors.length} dato(s) que no coinciden</span>}
            {errors.length > 0 && reviews.length > 0 && ' · '}
            {reviews.length > 0 && <span className="text-amber-300">⚠️ {reviews.length} para revisar</span>}
          </>
        )}
        <span className="ml-2 font-normal text-[10px] text-slate-400">
          ({c.years} años, {c.numbers} cifras, {c.names} nombres, {c.quotes} citas comprobados)
        </span>
      </summary>
      <p className="mt-2 text-[10px] text-slate-400">
        Se busca cada año, cifra, nombre y cita del guion en la investigación de la Etapa 1 (Deep Research y comprobación del Paso 4). Nada se cambia solo: corrige el guion antes de grabar la voz, o marca «Está bien» si el dato es correcto.
      </p>
      <div className="mt-2 space-y-1.5">
        {open.map((i) => {
          const clip = clipAtScriptOffset(script, doc?.clips, i.offset);
          return (
            <div key={i.id} className="rounded-lg border border-slate-800 bg-slate-950/70 p-2 text-[11px]">
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="font-semibold text-slate-100">
                    {i.severity === 'error' ? '❌' : '⚠️'} {KIND_LABEL[i.kind]}: «{i.text}»
                    {clip ? <span className="ml-1.5 text-[10px] font-normal text-slate-400">clip {clip}</span> : null}
                  </div>
                  <div className="text-slate-300">{i.detail}</div>
                  <div className="text-slate-500 italic">{i.context}</div>
                </div>
                <button
                  type="button"
                  onClick={() => toggleOk(i.id)}
                  className="shrink-0 rounded-md border border-slate-700 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800 cursor-pointer"
                >
                  Está bien
                </button>
              </div>
            </div>
          );
        })}
        {done.length > 0 && (
          <details className="text-[10px] text-slate-400">
            <summary className="cursor-pointer">Marcados como bien ({done.length})</summary>
            <div className="mt-1 space-y-1">
              {done.map((i) => (
                <div key={i.id} className="flex items-center justify-between gap-2">
                  <span>
                    ✅ {KIND_LABEL[i.kind]}: «{i.text}»
                  </span>
                  <button type="button" onClick={() => toggleOk(i.id)} className="underline cursor-pointer">
                    Deshacer
                  </button>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </details>
  );
}

interface VoiceIssue {
  key: string;
  kind: 'changed' | 'missing' | 'extra';
  severity: 'error' | 'review';
  reason?: string;
  expected: string;
  heard: string;
  startSec: number;
  endSec: number;
  sentence: string;
  heardConf: number | null;
  clipNumber?: number | null;
  dismissed?: boolean;
  fixed?: boolean;
}
interface FixState {
  fixId: string;
  issueKey: string;
  status: 'running' | 'ready' | 'failed' | 'applied';
  step: string;
  error?: string;
  clauseText?: string;
  heardInTake?: string;
  takeSaysIt?: boolean;
  appliedAt?: number;
}
interface VoiceState {
  ok: boolean;
  hasVoice: boolean;
  report: null | {
    createdAt: number;
    matchRate: number;
    scriptWords: number;
    audioDurationSec: number;
    issues: VoiceIssue[];
  };
  stale: boolean;
  reason: string;
  job: null | { kind: 'check' | 'fix'; status: string; step: string; error?: string; fixId?: string };
  fixes: FixState[];
}

const KIND_TEXT: Record<VoiceIssue['kind'], string> = {
  changed: 'La voz dice otra cosa',
  missing: 'La voz se salta palabras',
  extra: 'La voz añade palabras',
};

export function VoiceCheckPanel({ doc }: { doc: any }) {
  const docId = String(doc?.id || '');
  const lead = Array.isArray(doc?.audioTracks) ? doc.audioTracks[0] : null;
  const voiceKey = `${doc?.masterAudioUrl || ''}|${lead?.id || ''}|${lead?.duration || ''}|${String(doc?.voiceoverScript || '').length}`;
  const [state, setState] = useState<VoiceState | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const autoStartedRef = useRef<string>('');

  const load = useCallback(async () => {
    if (!docId) return null;
    try {
      const resp = await fetch(api(`/api/voice-check/state?docId=${encodeURIComponent(docId)}`), { cache: 'no-store' });
      if (!resp.ok) throw new Error(String(resp.status));
      const data = (await resp.json()) as VoiceState;
      setState(data);
      setError('');
      return data;
    } catch {
      setError('La revisión de la voz necesita la Mac encendida.');
      return null;
    }
  }, [docId]);

  const post = useCallback(
    async (pathName: string, body: Record<string, unknown>) => {
      try {
        const resp = await fetch(api(pathName), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ docId, ...body }),
        });
        const data = await resp.json().catch(() => null);
        if (!resp.ok || !data?.ok) throw new Error(data?.error || `Error ${resp.status}`);
        setState(data as VoiceState);
        setError('');
      } catch (e: any) {
        setError(String(e?.message || e));
      }
    },
    [docId]
  );

  // Open / new recording / new script: read the state; a missing or old review starts by itself
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const data = await load();
      if (cancelled || !data || !data.hasVoice || data.reason) return;
      const running = data.job && (data.job.status === 'running' || data.job.status === 'queued');
      const marker = `${docId}|${voiceKey}`;
      if (!running && (!data.report || data.stale) && autoStartedRef.current !== marker) {
        autoStartedRef.current = marker;
        await post('/api/voice-check/run', {});
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [docId, voiceKey, load, post]);

  const working = Boolean(
    state?.job && (state.job.status === 'running' || state.job.status === 'queued')
  ) || Boolean(state?.fixes?.some((f) => f.status === 'running'));
  useEffect(() => {
    if (!working) return;
    const t = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(t);
  }, [working, load]);

  if (!docId) return null;
  const report = state?.report || null;
  const issues = (report?.issues || []).filter((i) => !i.fixed);
  const open = issues.filter((i) => !i.dismissed);
  const errors = open.filter((i) => i.severity === 'error');
  const reviews = open.filter((i) => i.severity === 'review');
  const dismissed = issues.filter((i) => i.dismissed);
  const fixed = (report?.issues || []).filter((i) => i.fixed);
  const fixFor = (key: string) => state?.fixes?.find((f) => f.issueKey === key && f.status !== 'applied') || null;
  const audioUrl = (q: string) => withTunnelAccessParam(api(`/api/voice-check/audio?docId=${encodeURIComponent(docId)}&${q}`));

  const tone = !report ? 'border-slate-700 bg-slate-950/60' : errors.length ? 'border-red-500/50 bg-red-500/5' : reviews.length ? 'border-amber-500/40 bg-amber-500/5' : 'border-emerald-500/40 bg-emerald-500/5';

  return (
    <div className={`rounded-xl border px-3 py-2.5 space-y-2 ${tone}`}>
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="text-xs font-bold text-slate-100">
          🎙️ La voz contra el texto:{' '}
          {!state && !error && <span className="font-normal text-slate-400">cargando…</span>}
          {state?.reason === 'no-voice' && <span className="font-normal text-slate-400">todavía no hay voz grabada en la Mac</span>}
          {state?.reason === 'no-script' && <span className="font-normal text-slate-400">falta el texto de la voz</span>}
          {report && !working && (
            errors.length === 0 && reviews.length === 0 ? (
              <span className="text-emerald-300">la voz dice el texto ✅</span>
            ) : (
              <>
                {errors.length > 0 && <span className="text-red-300">❌ {errors.length} error(es)</span>}
                {errors.length > 0 && reviews.length > 0 && ' · '}
                {reviews.length > 0 && <span className="text-amber-300">⚠️ {reviews.length} para escuchar</span>}
              </>
            )
          )}
          {working && <span className="font-normal text-sky-300">{state?.job?.step || 'trabajando…'}</span>}
          {report && state?.stale && !working && <span className="ml-1 font-normal text-amber-300">(la voz o el texto cambiaron desde la revisión)</span>}
        </div>
        {state?.hasVoice && !state.reason && (
          <button
            type="button"
            disabled={working}
            onClick={() => post('/api/voice-check/run', {})}
            className="rounded-md border border-slate-700 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
          >
            🔁 Volver a revisar
          </button>
        )}
      </div>
      {error && <div className="text-[11px] text-amber-300">{error}</div>}
      {state?.job?.status === 'failed' && state.job.error && (
        <div className="text-[11px] text-red-300">No se pudo revisar: {state.job.error}</div>
      )}
      {report && (
        <p className="text-[10px] text-slate-400">
          La Mac escucha toda la voz y la compara palabra por palabra con el texto ({report.scriptWords} palabras, coincide el{' '}
          {(report.matchRate * 100).toFixed(1)} %). ❌ = la voz dice otro año o cifra, o se salta o añade palabras; ⚠️ = el reconocedor no está seguro: escúchalo. «Corregir frase» graba de nuevo solo esa frase con la misma voz y te deja escuchar el antes y el después; la voz solo se reemplaza cuando lo apruebas.
        </p>
      )}
      <div className="space-y-1.5">
        {[...errors, ...reviews].map((i) => {
          const fix = fixFor(i.key);
          return (
            <div key={i.key} className="rounded-lg border border-slate-800 bg-slate-950/70 p-2 text-[11px] space-y-1">
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="font-semibold text-slate-100">
                    {i.severity === 'error' ? '❌' : '⚠️'} {KIND_TEXT[i.kind]}
                    <span className="ml-1.5 text-[10px] font-normal text-slate-400">
                      {i.clipNumber ? `clip ${i.clipNumber} · ` : ''}voz {fmtClock(i.startSec)}
                    </span>
                  </div>
                  {i.expected && (
                    <div className="text-slate-300">
                      Texto: <span className="text-emerald-300">«{i.expected}»</span>
                    </div>
                  )}
                  <div className="text-slate-300">
                    La voz dice: <span className="text-red-300">«{i.heard || '(no se oye)'}»</span>
                  </div>
                  <div className="text-slate-500 italic">{i.sentence}</div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <audio controls preload="none" src={audioUrl(`start=${i.startSec}&end=${i.endSec}`)} className="h-7 w-44" />
                  <div className="flex gap-1">
                    {!fix && (
                      <button
                        type="button"
                        disabled={working || Boolean(busy)}
                        onClick={async () => {
                          setBusy(i.key);
                          await post('/api/voice-check/fix', { issueKey: i.key });
                          setBusy('');
                        }}
                        className="rounded-md bg-amber-500 px-2 py-0.5 text-[10px] font-bold text-slate-950 hover:bg-amber-400 disabled:opacity-50 cursor-pointer"
                      >
                        Corregir frase
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => post('/api/voice-check/dismiss', { key: i.key })}
                      className="rounded-md border border-slate-700 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800 cursor-pointer"
                    >
                      Está bien
                    </button>
                  </div>
                </div>
              </div>
              {fix && (
                <div className="rounded-md border border-sky-500/30 bg-sky-500/5 p-2 space-y-1">
                  {fix.status === 'running' && <div className="text-sky-300">⏳ {fix.step}</div>}
                  {fix.status === 'failed' && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-red-300">No se pudo corregir: {fix.error}</span>
                      <button
                        type="button"
                        onClick={() => post('/api/voice-check/discard', { fixId: fix.fixId })}
                        className="rounded-md border border-slate-700 px-2 py-0.5 text-[10px] text-slate-300 cursor-pointer"
                      >
                        Quitar
                      </button>
                    </div>
                  )}
                  {fix.status === 'ready' && (
                    <>
                      <div className="text-slate-300">
                        Frase regrabada: «{fix.clauseText}»
                        {fix.takeSaysIt === false && <span className="ml-1 text-amber-300">⚠️ {fix.step}</span>}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[10px] text-slate-400">Antes</span>
                        <audio controls preload="none" src={audioUrl(`fixId=${fix.fixId}&which=before`)} className="h-7 w-44" />
                        <span className="text-[10px] text-slate-400">Después</span>
                        <audio controls preload="none" src={audioUrl(`fixId=${fix.fixId}&which=after`)} className="h-7 w-44" />
                      </div>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          disabled={Boolean(busy)}
                          onClick={async () => {
                            if (!window.confirm('¿Reemplazar la frase en la voz del documental? Se guarda antes una copia de la voz actual.')) return;
                            setBusy(fix.fixId);
                            await post('/api/voice-check/apply', { fixId: fix.fixId });
                            setBusy('');
                          }}
                          className="rounded-md bg-emerald-500 px-2.5 py-1 text-[10px] font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50 cursor-pointer"
                        >
                          {busy === fix.fixId ? 'Reemplazando…' : '✅ Reemplazar en la voz'}
                        </button>
                        <button
                          type="button"
                          onClick={() => post('/api/voice-check/discard', { fixId: fix.fixId })}
                          className="rounded-md border border-slate-700 px-2.5 py-1 text-[10px] text-slate-300 hover:bg-slate-800 cursor-pointer"
                        >
                          Descartar
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {fixed.length > 0 && (
          <div className="text-[10px] text-emerald-300">✅ Corregidas en la voz: {fixed.map((i) => `«${i.expected}»`).join(', ')}</div>
        )}
        {dismissed.length > 0 && (
          <details className="text-[10px] text-slate-400">
            <summary className="cursor-pointer">Marcados como bien ({dismissed.length})</summary>
            <div className="mt-1 space-y-1">
              {dismissed.map((i) => (
                <div key={i.key} className="flex items-center justify-between gap-2">
                  <span>
                    ✅ «{i.expected || i.heard}» {i.clipNumber ? `(clip ${i.clipNumber})` : ''}
                  </span>
                  <button
                    type="button"
                    onClick={() => post('/api/voice-check/dismiss', { key: i.key, undo: true })}
                    className="underline cursor-pointer"
                  >
                    Deshacer
                  </button>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
