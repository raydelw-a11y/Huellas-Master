import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getMediaBridgeSnapshot, getOrderedMediaBridgeBases, isLocalMediaRuntimeOrigin } from '../utils/mediaBridge';

// Etapa 4 (Referencias @) y Etapa 6 (Producción): dónde se crean las imágenes y los clips de este documental.
// «Flow»: como siempre, a mano (el usuario pega los prompts en Flow; la extensión no toca Flow).
// «Gemini»: la Mac lo hace sola en Gemini web, uno tras otro (server/geminiProduction.ts): referencias, imágenes
// iniciales, videos de 10 s y la revisión de cada clip; lo que sale mal se rehace. Los archivos van a la carpeta del
// documental con los nombres de siempre, así que la página los encuentra como los de Flow. Esta pantalla solo
// elige, pulsa y muestra (igual en el iPhone).

type StepState = '' | 'pending' | 'working' | 'done' | 'error' | 'skipped';
interface ReviewInfo {
  verdict: 'ok' | 'warn' | 'bad';
  cause: 'imagen' | 'video' | '';
  objects: string;
  people?: string;
  summary: string;
  at: number;
  videoFile: string;
}
// 12/18/2026: Gemini checks the initial image before its video is made (two pictures at most per clip)
interface ImageCheckInfo {
  verdict: 'ok' | 'warn' | 'bad';
  summary: string;
  mustSee: string;
  mustNot: string;
  /** the second picture was still wrong: the video was made anyway, for the user to decide */
  gaveUp: boolean;
  at: number;
}
interface PreAnimateCheckInfo {
  verdict: 'ok' | 'warn' | 'bad';
  summary: string;
  luzVela?: 'ok' | 'fail';
  mode: 'warn-only';
  blocked: false;
  hasPrevFrame: boolean;
  at: number;
}
interface WaitingForVidsInfo {
  reason: string;
  at: number;
  rateLimited?: boolean;
}
interface PendingCandidateInfo {
  file: string;
  verdict: 'warn' | 'unreviewed';
  reason: string;
  at: number;
}
interface ClipRow {
  n: number;
  broll: boolean;
  archive: boolean;
  hasImage: boolean;
  hasVideo: boolean;
  image: StepState;
  video: StepState;
  imageAttempts: number;
  videoAttempts: number;
  review: ReviewInfo | null;
  imageCheck?: ImageCheckInfo | null;
  preAnimateCheck?: PreAnimateCheckInfo | null;
  waitingForVids?: WaitingForVidsInfo | null;
  pendingCandidate?: PendingCandidateInfo | null;
  note: string;
  /** the sheets of the characters its pictures are made with */
  sheets?: string[];
}
interface RefRow {
  tag: string;
  category: string;
  hasFile: boolean;
  status: StepState;
  note: string;
}
interface ProdStatus {
  ok: boolean;
  docId: string;
  engine: 'FLOW' | 'FLOW_AUTO' | 'GEMINI' | 'VIDS';
  vidsDocUrl?: string;
  flowProjectUrl?: string;
  flowChatUrl?: string;
  flowCdpReady?: boolean;
  /** the Chrome dedicated to Flow closes by itself after 30 minutes unused (only sent by the Mac that does it) */
  flowAutoClose?: boolean;
  flowCdpSource?: string;
  flowDedicatedReady?: boolean;
  flowDedicatedInitialized?: boolean;
  flowCdpHint?: string;
  running: boolean;
  stopRequested: boolean;
  phase: string;
  step: string;
  current: { kind: string; clip?: number; tag?: string; since: number } | null;
  lastError: string;
  log: string[];
  otherDocRunning: string;
  extensionSeenAgoMs: number | null;
  folderFound: boolean;
  clips: ClipRow[];
  refs: RefRow[];
  vidsPendingClips?: number[];
  vidsPendingReason?: string;
}

function serverOrigin(): string {
  if (typeof window === 'undefined' || isLocalMediaRuntimeOrigin()) return '';
  const origin = String(getMediaBridgeSnapshot().activeOrigin || getOrderedMediaBridgeBases()[0] || '').replace(/\/+$/, '');
  return origin && origin !== window.location.origin ? origin : '';
}
const api = (pathname: string) => `${serverOrigin()}${pathname}`;
const post = (pathname: string, body: Record<string, any>) =>
  fetch(api(pathname), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const verdictIcon = (v?: ReviewInfo | null) => (!v ? '' : v.verdict === 'ok' ? '✅' : v.verdict === 'warn' ? '⚠️' : '❌');
// 12/18/2026: a ⚠️ because of the initial image (its check gave up after two pictures, or the video review blamed the
// picture once its two pictures were used) is shown apart from a ⚠️ of the video
const imageWarned = (c: { review: ReviewInfo | null; imageCheck?: { gaveUp: boolean } | null }) =>
  Boolean(c.imageCheck?.gaveUp || (c.review?.verdict === 'warn' && c.review.cause === 'imagen'));
const videoIcon = (c: { review: ReviewInfo | null }) =>
  c.review?.verdict === 'warn' && c.review.cause === 'imagen' ? '' : verdictIcon(c.review);
const currentText = (c: ProdStatus['current']) => {
  if (!c) return '';
  const mins = Math.max(0, Math.round((Date.now() - c.since) / 60000));
  const what =
    c.kind === 'ref'
      ? `referencia ${c.tag}`
      : c.kind === 'image'
      ? `imagen inicial del clip ${c.clip}`
      : c.kind === 'video'
      ? `video del clip ${c.clip}`
      : c.kind === 'review'
      ? `revisión del clip ${c.clip}`
      : `B-Roll del clip ${c.clip}`;
  return `${what} (${mins} min)`;
};

export default function GeminiProductionPanel({ docId, mode }: { docId: string; mode: 'refs' | 'clips' }) {
  const [status, setStatus] = useState<ProdStatus | null>(null);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState(true);
  const [fromClip, setFromClip] = useState('');
  const [showAll, setShowAll] = useState(false);
  // the documentary on screen: a late answer about another one is never shown
  const docIdRef = useRef(docId);
  docIdRef.current = docId;

  const load = useCallback(async () => {
    try {
      const r = await fetch(api(`/api/gemini-prod/status?docId=${encodeURIComponent(docId)}`), { cache: 'no-store' });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j?.ok) throw new Error(j?.error || `La Mac respondió ${r.status}`);
      if (j.docId && j.docId !== docIdRef.current) return;
      setStatus(j);
      setLoadError('');
    } catch (e: any) {
      setLoadError(String(e?.message || e));
    }
  }, [docId]);

  useEffect(() => {
    setStatus(null);
    void load();
  }, [load]);
  useEffect(() => {
    const id = window.setInterval(() => void load(), status?.running ? 4000 : 20000);
    return () => window.clearInterval(id);
  }, [status?.running, load]);

  const act = async (pathname: string, body: Record<string, any>) => {
    setBusy(true);
    setNotice('');
    try {
      const r = await post(pathname, { docId, ...body });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j?.ok) setNotice(`⚠️ ${j?.error || `La Mac respondió ${r.status}.`}`);
      else if (!j.docId || j.docId === docIdRef.current) setStatus(j);
    } catch (e: any) {
      setNotice(`⚠️ No se pudo hablar con la Mac (${String(e?.message || e)}).`);
    } finally {
      setBusy(false);
    }
  };

  if (!status) {
    return (
      <div className="bg-[#14120f] border border-slate-800 rounded-2xl p-4 text-xs text-slate-400">
        {loadError ? `⚠️ No se pudo leer el estado de la Mac (${loadError}).` : 'Leyendo dónde se crean las imágenes y los clips…'}
      </div>
    );
  }

  // «Flow (automático)», «Gemini» and «Vids» are all automatic
  const isFlowAuto = status.engine === 'FLOW_AUTO';
  const isGemini = isFlowAuto || status.engine === 'GEMINI' || status.engine === 'VIDS';
  const isVids = status.engine === 'VIDS';
  const extensionAway = status.extensionSeenAgoMs === null || status.extensionSeenAgoMs > 2 * 60 * 1000;
  const clips = status.clips.filter((c) => !c.archive);
  const videoClips = clips.filter((c) => !c.broll);
  const counts = {
    images: clips.filter((c) => c.hasImage).length,
    videos: clips.filter((c) => c.hasVideo).length,
    ok: clips.filter((c) => c.review?.verdict === 'ok' && !imageWarned(c)).length,
    warn: clips.filter((c) => c.review?.verdict === 'warn' && c.review.cause !== 'imagen').length,
    warnImage: clips.filter((c) => c.review?.verdict !== 'bad' && imageWarned(c)).length,
    bad: clips.filter((c) => c.review?.verdict === 'bad').length,
  };
  const refsDone = status.refs.filter((r) => r.hasFile).length;
  const shownClips = clips.filter(
    (c) =>
      showAll ||
      c.review ||
      c.note ||
      (c.imageCheck && c.imageCheck.verdict !== 'ok') ||
      (c.preAnimateCheck && (c.preAnimateCheck.verdict !== 'ok' || c.preAnimateCheck.luzVela === 'fail')) ||
      Boolean(c.waitingForVids) ||
      Boolean(c.pendingCandidate) ||
      c.image === 'working' ||
      c.video === 'working'
  );

  return (
    <div className="bg-[#14120f] border border-violet-500/30 rounded-2xl p-4 space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="text-sm font-bold text-violet-200">
          {mode === 'refs' ? '🖼️ Dónde se crean las imágenes de referencia' : '🎬 Dónde se crean las imágenes iniciales y los clips'}
        </div>
        <div className="flex rounded-lg overflow-hidden border border-slate-700 text-xs font-bold flex-wrap">
          {(['FLOW', 'FLOW_AUTO', 'GEMINI', 'VIDS'] as const).map((eng) => (
            <button
              key={eng}
              disabled={busy || (status.running && eng === 'FLOW')}
              onClick={() => status.engine !== eng && void act('/api/gemini-prod/engine', { engine: eng })}
              className={`px-3 py-1.5 cursor-pointer disabled:cursor-not-allowed ${
                status.engine === eng ? 'bg-violet-500 text-slate-950' : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
              }`}
            >
              {eng === 'FLOW'
                ? 'Flow (a mano)'
                : eng === 'FLOW_AUTO'
                ? 'Flow (automático)'
                : eng === 'GEMINI'
                ? 'Gemini (automático)'
                : 'Vids (automático)'}
            </button>
          ))}
        </div>
      </div>

      {!isGemini ? (
        <p className="text-xs text-slate-400">
          Como siempre: copias los prompts y los pegas en Google Flow a mano. La extensión no toca Flow.
        </p>
      ) : (
        <>
          <p className="text-xs text-slate-400">
            {isFlowAuto
              ? mode === 'refs'
                ? 'La Mac opera Google Flow directamente vía Chrome DevTools (CDP), SIN tocar la extensión: envía las @Referencias en lotes de hasta 10 con Nano Banana 3 (0 cr), Gemini las revisa antes de seguir y pide al agente borrar y rehacer cualquier copia con error. Se quedan dentro de Flow (no se descargan a 04_Referencias).'
                : 'Lotes cerrados de hasta 10 en Google Flow (CDP sin extensión): primero 10 imágenes iniciales en Nano Banana 3 (0 cr) → Gemini las revisa y pide borrar/rehacer las que fallen hasta quedar ✅ → genera los videos separados (sin personas: Veo 3.1 Lite Lower Priority 0 cr · con personas: Omni 1.2 Flash) → descarga cada clip en 1080p, Gemini lo revisa y pide borrar/rehacer los que fallen antes de pasar al siguiente lote de 10. Las imágenes iniciales no se guardan en disco.'
              : mode === 'refs'
              ? `La Mac crea en Gemini web («Create image») la imagen de cada @Referencia que falte y la guarda como @Etiqueta.jpg en 04_Referencias. Los clips la usan después como referencia.${
                  isVids ? ' (Con «Vids», las imágenes se siguen creando en Gemini: Vids solo hace los videos.)' : ''
                }`
              : isVids
              ? 'La Mac crea en Gemini web la imagen inicial (16:9, con sus @Referencias) de cada clip que falte, y el video en Google Vids («Animate», 1080p, con la duración elegida en la Etapa 1). Con «Revisar cada clip», Gemini revisa la imagen inicial antes de crear el video (lo que debe verse y lo que no, texto, anacronismos, parecido con las referencias; como mucho 2 imágenes por clip) y después el clip segundo a segundo (líneas «Personas:» y «Objetos:»); lo que sale ❌ se rehace solo. Si Vids llega a su límite de uso, los videos siguientes se hacen en Gemini. Los clips que ya tienen video no se tocan.'
              : 'La Mac crea en Gemini web, uno tras otro, la imagen inicial (16:9, con sus @Referencias) y el video de 10 s de cada clip que falte. Con «Revisar cada clip», Gemini revisa la imagen inicial antes de crear el video (lo que debe verse y lo que no, texto, anacronismos, parecido con las referencias; como mucho 2 imágenes por clip) y después el clip segundo a segundo (líneas «Personas:» y «Objetos:»). Lo que sale ❌ se rehace solo (la imagen primero si el fallo viene de ella). Los clips que ya tienen video no se tocan.'}
          </p>
          {isFlowAuto && status.flowProjectUrl && (
            <a href={status.flowProjectUrl} target="_blank" rel="noreferrer" className="inline-block text-xs text-violet-300 underline hover:text-violet-200">
              🎬 Abrir proyecto en Google Flow (allí viven las @Referencias e imágenes iniciales)
            </a>
          )}
          {isFlowAuto && status.flowCdpReady === false && status.flowCdpHint && (
            <p className="text-xs text-amber-300">⚠️ {status.flowCdpHint}</p>
          )}
          {isFlowAuto && !status.flowDedicatedReady && (
            <div className="flex items-center gap-2 flex-wrap bg-slate-900/80 border border-violet-500/35 rounded-lg px-2.5 py-1.5 text-[11px] text-slate-200">
              <span>
                📱{' '}
                {status.flowDedicatedInitialized
                  ? 'Perfil dedicado de Flow listo (se abre solo en puerto 9223 al pulsar Empezar, 0 diálogos desde iPhone).'
                  : 'Para usarlo 100% desde el iPhone sin el aviso «Permitir depuración remota» en la Mac, abre una vez el Chrome dedicado de Flow e inicia sesión:'}
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setNotice('');
                  try {
                    const r = await fetch(`${serverOrigin()}/api/gemini-prod/flow-chrome/launch`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ docId, interactive: true }),
                    });
                    const d = await r.json().catch(() => ({}));
                    if (!r.ok || !d?.ok) setNotice(`⚠️ ${d?.error || `Error ${r.status}`}`);
                    else if (d?.hint || d?.message) setNotice(`✅ ${d.hint || d.message}`);
                    await load();
                  } catch (e: any) {
                    setNotice(`⚠️ ${e?.message || 'Sin conexión con la Mac.'}`);
                  } finally {
                    setBusy(false);
                  }
                }}
                className="px-2.5 py-1 rounded bg-violet-500/25 hover:bg-violet-500/40 border border-violet-400/50 text-violet-100 font-bold cursor-pointer disabled:opacity-50"
              >
                🌐 Abrir Chrome dedicado Flow (9223)
              </button>
            </div>
          )}
          {isFlowAuto && status.flowDedicatedReady && (
            <p className="text-[11px] text-emerald-300">
              ✅ Chrome dedicado para Flow activo (puerto 9223 · listo para operar desde el iPhone sin diálogos).
            </p>
          )}
          {isFlowAuto && typeof status.flowAutoClose === 'boolean' && (
            <label className="flex items-start gap-2 text-[11px] text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={status.flowAutoClose}
                disabled={busy}
                onChange={async (e) => {
                  const on = e.target.checked;
                  setBusy(true);
                  setNotice('');
                  try {
                    const r = await fetch(`${serverOrigin()}/api/gemini-prod/flow-chrome/auto-close`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ on }),
                    });
                    const d = await r.json().catch(() => ({}));
                    if (!r.ok || !d?.ok) setNotice(`⚠️ ${d?.error || `Error ${r.status}`}`);
                    await load();
                  } catch (err: any) {
                    setNotice(`⚠️ ${err?.message || 'Sin conexión con la Mac.'}`);
                  } finally {
                    setBusy(false);
                  }
                }}
              />
              <span>Cerrar el Chrome de Flow cuando lleve 8 minutos sin usarse. Se vuelve a abrir solo al empezar, sin quedarse delante.</span>
            </label>
          )}
          {isVids && mode === 'clips' && status.vidsDocUrl && (
            <a href={status.vidsDocUrl} target="_blank" rel="noreferrer" className="inline-block text-xs text-violet-300 underline hover:text-violet-200">
              🎞️ Abrir el documento de Vids de este documental (ahí quedan insertados los clips)
            </a>
          )}
          {extensionAway && (
            <p className="text-xs text-amber-300">
              ⚠️ La extensión de Chrome de la Mac no ha respondido en los últimos minutos: Chrome tiene que estar abierto en la Mac.
            </p>
          )}
          {!status.folderFound && <p className="text-xs text-amber-300">⚠️ No se encontró la carpeta del documental en la Mac.</p>}
          {status.otherDocRunning && (
            <p className="text-xs text-amber-300">⚠️ Gemini está trabajando en otro documental (solo hace un video a la vez).</p>
          )}

          <div className="flex items-center gap-2 flex-wrap text-xs">
            {!status.running ? (
              <>
                <button
                  disabled={busy || Boolean(status.otherDocRunning)}
                  onClick={() =>
                    void act('/api/gemini-prod/start', {
                      scope: mode,
                      review,
                      ...(mode === 'clips' && Number(fromClip) > 0 ? { fromClip: Number(fromClip) } : {}),
                    })
                  }
                  className="px-3 py-1.5 rounded-lg bg-violet-500 hover:bg-violet-400 text-slate-950 font-bold cursor-pointer disabled:opacity-50"
                >
                  {status.phase === 'stopped' || status.phase === 'limit' || status.phase === 'error'
                    ? '▶️ Retomar donde se quedó'
                    : isFlowAuto
                    ? mode === 'refs'
                      ? '▶️ Crear @Referencias en Flow (lotes de 10)'
                      : '▶️ Empezar Flow automático (lotes de 10 · 1080p)'
                    : isVids && mode === 'clips'
                    ? '▶️ Empezar (Gemini + Vids)'
                    : '▶️ Empezar en Gemini'}
                </button>
                {mode === 'clips' && (
                  <>
                    <label className="flex items-center gap-1 text-slate-300">
                      <input type="checkbox" checked={review} onChange={(e) => setReview(e.target.checked)} /> Revisar cada clip
                    </label>
                    <label className="flex items-center gap-1 text-slate-300">
                      desde el clip
                      <input
                        value={fromClip}
                        onChange={(e) => setFromClip(e.target.value.replace(/[^0-9]/g, ''))}
                        placeholder="1"
                        className="w-14 bg-slate-900 border border-slate-700 rounded px-1 py-0.5 text-slate-200"
                      />
                    </label>
                  </>
                )}
              </>
            ) : (
              <button
                disabled={busy || status.stopRequested}
                onClick={() => void act('/api/gemini-prod/stop', {})}
                className="px-3 py-1.5 rounded-lg bg-rose-500 hover:bg-rose-400 text-slate-950 font-bold cursor-pointer disabled:opacity-50"
              >
                {status.stopRequested ? '⏹️ Parando…' : '⏹️ Parar'}
              </button>
            )}
            <span className="text-slate-400">
              {mode === 'refs'
                ? isFlowAuto
                  ? `Referencias listas en Flow: ${refsDone}/${status.refs.length}`
                  : `Referencias con imagen: ${refsDone}/${status.refs.length}`
                : isFlowAuto
                ? `Clips 1080p guardados: ${counts.videos}/${clips.length} (${videoClips.length} videos, ${
                    clips.length - videoClips.length
                  } B-Roll) · ✅ ${counts.ok} · ⚠️ video ${counts.warn} · 🖼️⚠️ imagen ${counts.warnImage} · ❌ ${counts.bad}`
                : `Imágenes ${counts.images}/${clips.length} · Videos ${counts.videos}/${clips.length} (${videoClips.length} con video de Gemini, ${
                    clips.length - videoClips.length
                  } B-Roll) · ✅ ${counts.ok} · ⚠️ video ${counts.warn} · 🖼️⚠️ imagen ${counts.warnImage} · ❌ ${counts.bad}`}
            </span>
          </div>

          {(status.running || status.step) && (
            <div className="text-xs text-slate-200 bg-slate-900/70 border border-slate-800 rounded-lg px-3 py-2">
              {status.running && status.current ? <div className="text-violet-200">⏳ Ahora: {currentText(status.current)}</div> : null}
              <div>{status.step}</div>
            </div>
          )}
          {notice && <p className="text-xs text-amber-300">{notice}</p>}
          {!status.running && mode === 'clips' && (status.vidsPendingClips?.length || 0) > 0 && (
            <div className="text-xs bg-amber-500/10 border border-amber-400/40 text-amber-200 rounded-lg px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
              <span>
                ⏳ {status.vidsPendingClips!.length} clip(s) esperando a Google Vids (no saltan a Flow pagado): clips{' '}
                {status.vidsPendingClips!.join(', ')}
                {status.vidsPendingReason ? ` · ${status.vidsPendingReason}` : ''}
              </span>
              <button
                disabled={busy || Boolean(status.otherDocRunning)}
                onClick={() =>
                  void act('/api/gemini-prod/start', {
                    scope: 'clips',
                    onlyClips: status.vidsPendingClips,
                    review,
                  })
                }
                className="px-2.5 py-1 rounded-md bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold cursor-pointer disabled:opacity-50"
              >
                🔄 Reintentar {status.vidsPendingClips!.length} clip(s) pendientes en Vids
              </button>
            </div>
          )}

          {mode === 'refs' ? (
            <div className="flex flex-wrap gap-1.5 text-[11px]">
              {status.refs.map((r) => (
                <span
                  key={r.tag}
                  title={r.note || ''}
                  className={`px-2 py-0.5 rounded border ${
                    r.hasFile
                      ? 'border-emerald-500/40 text-emerald-300'
                      : r.status === 'working'
                      ? 'border-violet-500/50 text-violet-200'
                      : r.status === 'error'
                      ? 'border-rose-500/40 text-rose-300'
                      : 'border-slate-700 text-slate-400'
                  }`}
                >
                  {r.hasFile ? '✅' : r.status === 'working' ? '⏳' : r.status === 'error' ? '⚠️' : '·'} {r.tag}
                </span>
              ))}
            </div>
          ) : (
            <div className="space-y-1">
              <label className="flex items-center gap-1 text-[11px] text-slate-400">
                <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> Ver todos los clips (si no, solo los
                revisados o con avisos)
              </label>
              <div className="max-h-80 overflow-y-auto space-y-1 pr-1">
                {shownClips.map((c) => (
                  <div key={c.n} className="text-[11px] bg-slate-900/60 border border-slate-800 rounded-lg px-2 py-1.5 flex gap-2 items-start">
                    <div className="w-24 shrink-0 font-bold text-slate-200 whitespace-nowrap">
                      Clip {c.n} {videoIcon(c)}
                      {imageWarned(c) ? ' 🖼️⚠️' : ''}
                    </div>
                    <div className="flex-1 min-w-0 text-slate-300 space-y-0.5">
                      <div className="text-slate-500">
                        {c.broll ? 'B-Roll · ' : ''}imagen {c.hasImage ? '✓' : c.image === 'working' ? '⏳' : '—'} · video{' '}
                        {c.hasVideo ? '✓' : c.video === 'working' ? '⏳' : '—'}
                        {c.videoAttempts > 1 ? ` · ${c.videoAttempts} intentos` : ''}
                      </div>
                      {c.sheets && (
                        <div className="text-slate-400">
                          👤 Ficha:{' '}
                          {c.sheets
                            .map((tag) => {
                              const ref = status.refs.find((r) => r.tag === tag);
                              // whether Flow has them is only known once a production has looked
                              const missing = isFlowAuto && !ref?.status ? ' (sin comprobar)' : ' (no está hecha)';
                              return `${tag.replace(/^@/, '').replace(/_/g, ' ')}${ref?.hasFile ? '' : missing}`;
                            })
                            .join(' · ')}
                        </div>
                      )}
                      {c.imageCheck && (
                        <div className={c.imageCheck.gaveUp ? 'text-amber-300' : 'text-slate-400'}>
                          🖼️ Imagen inicial {c.imageCheck.verdict === 'ok' ? '✅' : c.imageCheck.verdict === 'warn' ? '⚠️' : '❌'}
                          {c.imageCheck.summary ? `: ${c.imageCheck.summary}` : ''}
                          {c.imageCheck.gaveUp
                            ? ` — sigue mal tras 2 imágenes; ${c.hasVideo ? 'el video se hizo igual' : 'se sigue con el video igual'}: decide tú (🖼️ Rehacer imagen y video).`
                            : ''}
                        </div>
                      )}
                      {c.preAnimateCheck && (c.preAnimateCheck.verdict === 'bad' || c.preAnimateCheck.verdict === 'warn' || c.preAnimateCheck.luzVela === 'fail') && (
                        <div
                          className="text-amber-300/90 text-[11px]"
                          title={c.preAnimateCheck.summary || 'Aviso previo a animar (no bloqueante)'}
                        >
                          {c.preAnimateCheck.verdict === 'ok' && c.preAnimateCheck.luzVela === 'fail'
                            ? '🕯️ Aviso de luz/velas (solo aviso, veredicto ✅)'
                            : `⚠️ Aviso previo a animar (no bloqueante)${c.preAnimateCheck.luzVela === 'fail' ? ' · 🕯️ Luz/velas' : ''}`}
                          {c.preAnimateCheck.summary ? `: ${c.preAnimateCheck.summary}` : ''}
                        </div>
                      )}
                      {c.review?.summary && <div>{c.review.summary}</div>}
                      {c.review?.people && <div className="text-slate-400">Personas: {c.review.people}</div>}
                      {c.review?.objects && <div className="text-slate-400">Objetos: {c.review.objects}</div>}
                      {c.note && <div className="text-amber-300">{c.note}</div>}
                    </div>
                    {!status.running && !c.broll && (
                      <div className="flex flex-col gap-1 shrink-0">
                        <button
                          disabled={busy || Boolean(status.otherDocRunning)}
                          onClick={() => void act('/api/gemini-prod/start', { scope: 'clips', onlyClips: [c.n], redo: true, review })}
                          className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer disabled:opacity-50"
                        >
                          🔁 Rehacer video
                        </button>
                        <button
                          disabled={busy || Boolean(status.otherDocRunning)}
                          onClick={() =>
                            void act('/api/gemini-prod/start', { scope: 'clips', onlyClips: [c.n], redo: true, redoImage: true, review })
                          }
                          className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer disabled:opacity-50"
                        >
                          🖼️ Rehacer imagen y video
                        </button>
                      </div>
                    )}
                  </div>
                ))}
                {!shownClips.length && <div className="text-[11px] text-slate-500">Todavía no hay clips revisados ni avisos.</div>}
              </div>
            </div>
          )}

          {status.log.length > 0 && (
            <details className="text-[11px] text-slate-400">
              <summary className="cursor-pointer">Registro</summary>
              <div className="mt-1 space-y-0.5 max-h-48 overflow-y-auto">
                {status.log
                  .slice()
                  .reverse()
                  .map((l, i) => (
                    <div key={i}>{l}</div>
                  ))}
              </div>
            </details>
          )}
        </>
      )}
    </div>
  );
}
