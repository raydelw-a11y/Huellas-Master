// The whole documentary checked before it is exported (12/24/2026): the Mac's own check of the montage and its files,
// a light copy of the montage (720p, as it would be exported) and Gemini on that copy in pieces of 5 minutes. One list,
// in the documentary's order, with the second to go to and the user's decision («arreglar» / «dejar así»). Nothing in
// the documentary changes by itself.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { withTunnelAccessParam } from '../utils/mediaBridge';
import { ViewerReviewCard } from './ViewerReviewCard';

type Severity = 'grave' | 'aviso' | 'info';
type Mark = 'arreglar' | 'dejar';

interface Finding {
  id: string;
  severity: Severity;
  kind: string;
  clipNumber?: number;
  atSec?: number;
  title: string;
  detail: string;
  // (Gemini's)
  copySec?: number;
  frame?: string;
  type?: string;
}

export interface DocReviewTechRequest {
  clips: any[];
  voiceStartSec: number | null;
  missing: string[];
}

interface Props {
  docId: string;
  docTitle: string;
  serverOrigin: () => string;
  onClose: () => void;
  /** moves the editor's playhead to that second of its timeline */
  onGoTo: (sec: number) => void;
  /** the montage as the editor would export it, for the Mac's check */
  buildTechRequest: () => DocReviewTechRequest;
  /** the editor makes the light copy through its own export (720p, kept outside the documentary's folder) */
  runReviewCopy: () => Promise<{ ok: boolean; message: string }>;
  isRendering: boolean;
}

const mmss = (sec: number | undefined) => {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return '—';
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
};
const at = (ms: number | undefined) => {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleString('es-ES', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', month: 'numeric', day: 'numeric' });
  } catch {
    return '';
  }
};
const SEV_LABEL: Record<Severity, string> = { grave: 'Grave', aviso: 'Aviso', info: 'Nota' };
const SEV_CLASS: Record<Severity, string> = {
  grave: 'bg-rose-500/20 text-rose-200 border-rose-500/40',
  aviso: 'bg-amber-500/20 text-amber-100 border-amber-500/40',
  info: 'bg-slate-500/20 text-slate-200 border-slate-500/40',
};

async function getJson(url: string, init?: RequestInit, timeoutMs = 15000): Promise<any> {
  const ctl = new AbortController();
  const timer = window.setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...init, signal: ctl.signal });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data?.ok) throw new Error(String(data?.error || `La Mac respondió ${r.status}.`));
    return data;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * What to tell the user before a 16:9 export ('' = nothing): the documentary was never reviewed whole, or grave
 * findings are still open. A Mac that cannot answer in time says nothing (the export is never held back by it).
 */
export async function docReviewExportNote(origin: string, docId: string): Promise<string> {
  if (!origin || !docId) return '';
  try {
    const s = await getJson(`${origin}/api/doc-review/summary?docId=${encodeURIComponent(docId)}`, undefined, 4000);
    if (!s.tech && !s.gemini) return 'Este documental no se ha revisado entero (repaso técnico de la Mac y Gemini).';
    if (Number(s.openGrave) > 0) {
      return `La revisión del documental tiene ${s.openGrave} ${Number(s.openGrave) === 1 ? 'aviso grave' : 'avisos graves'} sin decidir («Arreglar» o «Dejar así»).`;
    }
    return '';
  } catch {
    return '';
  }
}

export default function DocReviewPanel(props: Props) {
  const { docId, serverOrigin } = props;
  const [tech, setTech] = useState<any>(null);
  const [gemini, setGemini] = useState<any>(null);
  // the Mac is still cutting pieces or pictures from the light copy (also after a limit stopped the run)
  const [geminiBusy, setGeminiBusy] = useState(false);
  const [copy, setCopy] = useState<any>(null);
  const [marks, setMarks] = useState<Record<string, { mark: Mark }>>({});
  const [busy, setBusy] = useState<'' | 'tech' | 'copy' | 'gemini'>('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [filter, setFilter] = useState<'todo' | Severity>('todo');
  const [hideLeft, setHideLeft] = useState(true);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const api = useCallback((p: string) => `${serverOrigin()}${p}`, [serverOrigin]);
  const q = `docId=${encodeURIComponent(docId)}`;

  const refresh = useCallback(async () => {
    try {
      const [t, g, c, m] = await Promise.all([
        getJson(api(`/api/doc-review/tech?${q}`)).catch(() => null),
        getJson(api(`/api/doc-review/gemini?${q}`)).catch(() => null),
        getJson(api(`/api/doc-review/copy?${q}`)).catch(() => null),
        getJson(api(`/api/doc-review/marks?${q}`)).catch(() => null),
      ]);
      if (!alive.current) return;
      if (t) setTech(t);
      if (g) {
        setGemini(g.review);
        setGeminiBusy(Boolean(g.busy));
      }
      if (c) setCopy(c.copy);
      if (m) setMarks(m.marks || {});
    } catch {}
  }, [api, q]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const techRunning = Boolean(tech?.running?.thisDoc);
  const geminiRunning = gemini?.status === 'running';
  // (while something runs, the list follows it)
  useEffect(() => {
    if (!techRunning && !geminiRunning && !geminiBusy && busy !== 'copy') return;
    const id = window.setInterval(() => void refresh(), 4000);
    return () => window.clearInterval(id);
  }, [techRunning, geminiRunning, geminiBusy, busy, refresh]);

  const runTech = async () => {
    setError('');
    setNote('');
    setBusy('tech');
    try {
      const reqBody = props.buildTechRequest();
      await getJson(api('/api/doc-review/tech'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, ...reqBody }),
      });
      setNote('Repaso técnico en marcha: mira cada clip y su archivo (unos minutos la primera vez).');
      await refresh();
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy('');
    }
  };

  const runCopy = async () => {
    setError('');
    setNote('Haciendo la copia ligera (720p) con la exportación de la Mac; el documental no se toca.');
    setBusy('copy');
    try {
      const r = await props.runReviewCopy();
      if (!r.ok) setError(r.message || 'La copia ligera no terminó.');
      else setNote(r.message || 'Copia ligera lista.');
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy('');
      void refresh();
    }
  };

  const runGemini = async () => {
    setError('');
    setNote('');
    setBusy('gemini');
    try {
      const r = await getJson(api('/api/doc-review/gemini'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId }),
      });
      setNote(`Gemini revisa ${r.chunks} ${r.chunks === 1 ? 'trozo' : 'trozos'} de 5 minutos como mucho, en pestañas aparte.`);
      await refresh();
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy('');
    }
  };

  const cancel = async (what: 'tech' | 'gemini') => {
    try {
      await getJson(api(`/api/doc-review/${what}/cancel`), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    } catch {}
    void refresh();
  };

  const setMark = async (id: string, mark: Mark | '') => {
    setMarks((m) => {
      const next = { ...m };
      if (mark) next[id] = { mark };
      else delete next[id];
      return next;
    });
    try {
      const r = await getJson(api('/api/doc-review/mark'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, id, mark }),
      });
      if (alive.current) setMarks(r.marks || {});
    } catch (e: any) {
      setError(String(e?.message || e));
    }
  };

  const findings: Finding[] = useMemo(() => {
    const list: Finding[] = [];
    if (tech?.last?.ok) list.push(...(tech.last.findings || []));
    if (gemini && Array.isArray(gemini.findings)) list.push(...gemini.findings);
    // In the order they play: what has no second first (the whole documentary), then the gancho (it plays before the
    // documentary, so its seconds of the copy go before every second of the timeline), then the timeline
    const playOrder = (f: Finding) =>
      typeof f.atSec === 'number' ? f.atSec : f.kind === 'gemini' && typeof f.copySec === 'number' ? f.copySec - 1e6 : -2e6;
    return list.sort((a, b) => playOrder(a) - playOrder(b));
  }, [tech, gemini]);
  const shown = findings.filter((f) => (filter === 'todo' || f.severity === filter) && !(hideLeft && marks[f.id]?.mark === 'dejar'));
  const counts = useMemo(() => {
    const c: Record<Severity, number> = { grave: 0, aviso: 0, info: 0 };
    for (const f of findings) c[f.severity]++;
    return c;
  }, [findings]);
  const openGrave = findings.filter((f) => f.severity === 'grave' && marks[f.id]?.mark !== 'dejar').length;

  const geminiDone = gemini ? gemini.chunks?.filter((c: any) => c.status === 'done').length || 0 : 0;
  const geminiTotal = gemini?.chunks?.length || 0;

  const panel = (
    <div className="fixed inset-0 z-[420] bg-black/80 backdrop-blur-sm flex items-center justify-center p-3" data-doc-review-panel="true">
      {/* (on a phone the whole panel scrolls, with its title and «Cerrar» kept on top: with only the list scrolling, the
          three steps left room for one finding at a time) */}
      <div className="w-[min(64rem,100%)] max-h-[92vh] flex flex-col overflow-y-auto sm:overflow-visible rounded-2xl border border-slate-700 bg-slate-950 text-slate-100 shadow-2xl">
        <div className="sticky top-0 z-10 sm:static flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-800 bg-slate-950 rounded-t-2xl">
          <div className="min-w-0">
            <div className="text-sm font-black">🔎 Revisión del documental entero</div>
            <div className="text-[11px] text-slate-400 truncate">{props.docTitle}</div>
          </div>
          <button type="button" onClick={props.onClose} className="px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-bold">
            Cerrar
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-2 px-4 py-3 border-b border-slate-800 text-[11px]">
          <div className="rounded-xl border border-slate-800 p-2.5">
            <div className="font-black text-xs mb-1">1 · Repaso técnico (Mac)</div>
            <div className="text-slate-400 mb-2">
              Archivos que tomaría la exportación, imagen congelada o en negro, la voz y los interruptores.
              {tech?.last ? (
                <div className="mt-1 text-slate-300">
                  Último: {at(tech.last.at)} · {tech.last.ok ? `${tech.last.counts.grave} graves, ${tech.last.counts.aviso} avisos` : `sin terminar (${tech.last.error || ''})`}
                </div>
              ) : null}
              {techRunning ? (
                <div className="mt-1 text-teal-300">
                  En marcha: {tech.running.step} ({tech.running.done}/{tech.running.total})
                </div>
              ) : null}
            </div>
            {techRunning ? (
              <button type="button" onClick={() => void cancel('tech')} className="px-2.5 py-1 rounded-lg bg-rose-700 hover:bg-rose-600 font-bold">
                Parar
              </button>
            ) : (
              <button type="button" disabled={busy !== ''} onClick={() => void runTech()} className="px-2.5 py-1 rounded-lg bg-teal-600 hover:bg-teal-500 disabled:opacity-50 font-bold">
                Revisar ahora
              </button>
            )}
          </div>

          <div className="rounded-xl border border-slate-800 p-2.5">
            <div className="font-black text-xs mb-1">2 · Copia ligera (720p)</div>
            <div className="text-slate-400 mb-2">
              El montaje tal como saldría (voz, música, textos, logo y gancho), pequeño y fuera de la carpeta del documental.
              {copy ? (
                <div className="mt-1 text-slate-300">
                  Hecha: {at(copy.at)} · {mmss(copy.copySec)} · {copy.clips} clips
                </div>
              ) : (
                <div className="mt-1 text-slate-300">Todavía no hay copia.</div>
              )}
            </div>
            <button
              type="button"
              disabled={busy !== '' || props.isRendering || geminiRunning || geminiBusy}
              onClick={() => void runCopy()}
              className="px-2.5 py-1 rounded-lg bg-teal-600 hover:bg-teal-500 disabled:opacity-50 font-bold"
              title={
                props.isRendering
                  ? 'Hay una exportación en marcha'
                  : geminiRunning || geminiBusy
                  ? 'La revisión con Gemini está usando la copia: espera a que termine o párala'
                  : ''
              }
            >
              {busy === 'copy' ? 'Haciendo la copia…' : copy ? 'Rehacer la copia' : 'Hacer la copia'}
            </button>
          </div>

          <div className="rounded-xl border border-slate-800 p-2.5">
            <div className="font-black text-xs mb-1">3 · Gemini por trozos de 5 min</div>
            <div className="text-slate-400 mb-2">
              Cada trozo con lo que dice la voz, sus clips y sus textos. Lo que Gemini señala es una sospecha: míralo antes de cambiar nada.
              {gemini ? (
                <div className={`mt-1 ${gemini.status === 'limit' || gemini.status === 'failed' ? 'text-rose-300' : 'text-slate-300'}`}>
                  {gemini.status === 'running'
                    ? `En marcha: ${geminiDone}/${geminiTotal} trozos`
                    : `${at(gemini.endedAt || gemini.startedAt)} · ${geminiDone}/${geminiTotal} trozos${gemini.error ? ` · ${gemini.error}` : ''}`}
                </div>
              ) : null}
            </div>
            {geminiRunning ? (
              <button type="button" onClick={() => void cancel('gemini')} className="px-2.5 py-1 rounded-lg bg-rose-700 hover:bg-rose-600 font-bold">
                Parar
              </button>
            ) : (
              <button
                type="button"
                disabled={busy !== '' || !copy || props.isRendering || geminiBusy}
                onClick={() => void runGemini()}
                className="px-2.5 py-1 rounded-lg bg-teal-600 hover:bg-teal-500 disabled:opacity-50 font-bold"
                title={
                  !copy
                    ? 'Primero la copia ligera'
                    : props.isRendering
                    ? 'Hay una exportación en marcha'
                    : geminiBusy
                    ? 'Todavía terminan los últimos trozos de la revisión anterior'
                    : ''
                }
              >
                {gemini ? 'Revisar otra vez (solo lo que cambió)' : 'Revisar con Gemini'}
              </button>
            )}
          </div>
        </div>

        {(error || note) && (
          <div className={`px-4 py-2 text-[11px] border-b border-slate-800 ${error ? 'text-rose-200 bg-rose-950/40' : 'text-teal-100 bg-teal-950/30'}`}>{error || note}</div>
        )}

        <div className="px-4 py-2 border-b border-slate-800">
          <ViewerReviewCard
            kind="documental"
            docId={docId}
            title={props.docTitle}
            api={(p) => withTunnelAccessParam(api(p))}
            showDocToggle
            compact
            disabledReason={!copy ? 'Primero haz la copia ligera del montaje.' : props.isRendering ? 'Hay una exportación en marcha.' : ''}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-slate-800 text-[11px]">
          {(['todo', 'grave', 'aviso', 'info'] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setFilter(k)}
              className={`px-2 py-0.5 rounded-full border ${filter === k ? 'bg-slate-200 text-slate-900 border-slate-200' : 'border-slate-700 text-slate-300 hover:bg-slate-800'}`}
            >
              {k === 'todo' ? `Todo (${findings.length})` : `${SEV_LABEL[k]} (${counts[k]})`}
            </button>
          ))}
          <label className="flex items-center gap-1 ml-auto text-slate-400">
            <input type="checkbox" checked={hideLeft} onChange={(e) => setHideLeft(e.target.checked)} />
            Ocultar «dejar así»
          </label>
          <span className={openGrave > 0 ? 'text-rose-300 font-bold' : 'text-emerald-300'}>
            {openGrave > 0 ? `${openGrave} graves sin decidir` : findings.length ? 'Ningún grave sin decidir' : ''}
          </span>
        </div>

        <div className="flex-none sm:flex-1 overflow-visible sm:overflow-y-auto px-2 py-2">
          {shown.length === 0 ? (
            <div className="text-center text-xs text-slate-500 py-10">
              {findings.length === 0 ? 'Todavía no hay resultados: empieza por el repaso técnico.' : 'Nada con este filtro.'}
            </div>
          ) : (
            shown.map((f) => {
              const m = marks[f.id]?.mark;
              const goSec = typeof f.atSec === 'number' ? f.atSec : undefined;
              return (
                // (on a phone the text gets its own line and the buttons go in a row under it: beside the picture it
                // was one word per line)
                <div key={f.id} className={`flex flex-wrap sm:flex-nowrap gap-2 items-start rounded-xl border px-2.5 py-2 mb-1.5 ${m === 'dejar' ? 'opacity-50 border-slate-800' : 'border-slate-800 bg-slate-900/50'}`}>
                  <div className="w-14 shrink-0 text-[11px] font-mono text-slate-300 pt-0.5">{goSec !== undefined ? mmss(goSec) : f.kind === 'gemini' ? 'Gancho' : '—'}</div>
                  <span className={`shrink-0 text-[10px] font-bold px-1.5 py-0.5 rounded border ${SEV_CLASS[f.severity]}`}>{SEV_LABEL[f.severity]}</span>
                  {f.frame ? (
                    <img
                      src={withTunnelAccessParam(`${serverOrigin()}/api/doc-review/frame?${q}&name=${encodeURIComponent(f.frame)}`)}
                      alt=""
                      className="w-28 shrink-0 rounded border border-slate-800"
                      loading="lazy"
                    />
                  ) : null}
                  <div className="min-w-0 flex-1 basis-full sm:basis-0">
                    <div className="text-xs font-bold text-slate-100">
                      {f.kind === 'gemini' ? '✦ ' : ''}
                      {f.title}
                    </div>
                    {f.detail ? <div className="text-[11px] text-slate-400">{f.detail}</div> : null}
                  </div>
                  <div className="flex flex-row sm:flex-col gap-1 shrink-0">
                    {goSec !== undefined ? (
                      <button type="button" onClick={() => props.onGoTo(goSec)} className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[11px] font-bold">
                        Ir
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => void setMark(f.id, m === 'arreglar' ? '' : 'arreglar')}
                      className={`px-2 py-0.5 rounded text-[11px] font-bold ${m === 'arreglar' ? 'bg-amber-500 text-slate-950' : 'bg-slate-800 hover:bg-slate-700'}`}
                    >
                      Arreglar
                    </button>
                    <button
                      type="button"
                      onClick={() => void setMark(f.id, m === 'dejar' ? '' : 'dejar')}
                      className={`px-2 py-0.5 rounded text-[11px] font-bold ${m === 'dejar' ? 'bg-emerald-500 text-slate-950' : 'bg-slate-800 hover:bg-slate-700'}`}
                    >
                      Dejar así
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
  return typeof document !== 'undefined' ? createPortal(panel, document.body) : panel;
}
