import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  getMediaBridgeSnapshot,
  getOrderedMediaBridgeBases,
  isLocalMediaRuntimeOrigin,
  withTunnelAccessParam,
} from '../utils/mediaBridge';

// Other-language versions of a documentary for YouTube. One panel, shown in three stages: the thumbnail
// (Etapa 3), the subtitles file (Etapa 7) and the narrator's voice (Etapa 2). Spanish is the documentary
// itself; these are extra files, made by hand one language at a time and kept on the Mac in the
// documentary's 08_Idiomas folder. They never enter the editor or the exported video.
// The Mac does all the work (server/langVersions.ts): this panel only asks and shows, so it is the same on
// the iPhone.

type LangKind = 'thumbnail' | 'srt' | 'voice';
type Orientation = 'horizontal' | 'vertical';
/** The two thumbnail formats: each language has one button for each */
const THUMB_FORMATS: Array<{ o: Orientation; label: string; name: string }> = [
  { o: 'horizontal', label: '16:9', name: 'horizontal' },
  { o: 'vertical', label: '9:16', name: 'vertical' },
];

interface LangJobInfo {
  status: 'queued' | 'running' | 'done' | 'error' | 'cancelled';
  step: string;
  done: number;
  total: number;
  error: string;
  startedAt: number;
  finishedAt: number;
}
interface LangFileInfo {
  name: string;
  size: number;
  mtimeMs: number;
}
interface LangRow {
  code: string;
  name: string;
  kinds: LangKind[];
  rtl: boolean;
  folder: string;
  translated: number;
  srt: (LangFileInfo & { cues: number; stale: boolean }) | null;
  voice:
    | (LangFileInfo & {
        durationSec: number;
        segments: number;
        spedUp: number;
        maxLateSec: number;
        videoDurationSec: number;
        stale: boolean;
      })
    | null;
  /** The audio to upload to YouTube: the translated voice over the video's music and effects */
  mix?: LangFileInfo | null;
  mixMissing?: string;
  voiceCallsLeft: number;
  thumbText: string;
  thumbnail: { horizontal: LangFileInfo | null; vertical: LangFileInfo | null };
  jobs: { srt: LangJobInfo | null; voice: LangJobInfo | null; thumbnail: LangJobInfo | null };
}
interface LangStatus {
  ok: boolean;
  hasFolder: boolean;
  base: {
    fileName: string;
    mtimeMs: number;
    cues: number;
    sentences: number;
    segments: number;
    voiceBlocks?: number;
    hookLines: number;
    endSec: number;
  } | null;
  baseError: string;
  /** '' = the last export left the music and effects without the Spanish voice */
  baseStemProblem?: string;
  thumbSource: string;
  officialThumb: { horizontal: boolean; vertical: boolean };
  extensionSeenAgoMs: number | null;
  languages: LangRow[];
}

function langServerOrigin(): string {
  if (typeof window === 'undefined' || isLocalMediaRuntimeOrigin()) return '';
  const origin = String(getMediaBridgeSnapshot().activeOrigin || getOrderedMediaBridgeBases()[0] || '').replace(/\/+$/, '');
  return origin && origin !== window.location.origin ? origin : '';
}
const langApi = (pathname: string) => `${langServerOrigin()}${pathname}`;
const langFileUrl = (
  docId: string,
  lang: string,
  kind: LangKind | 'mix',
  opts: { orientation?: Orientation; download?: boolean; preview?: boolean; stamp?: number } = {}
) =>
  withTunnelAccessParam(
    `${langServerOrigin()}/api/lang-versions/file?docId=${encodeURIComponent(docId)}&lang=${encodeURIComponent(lang)}&kind=${kind}` +
      `${opts.orientation ? `&orientation=${opts.orientation}` : ''}${opts.download ? '&download=1' : ''}${opts.preview ? '&preview=1' : ''}` +
      `${opts.stamp ? `&t=${Math.round(opts.stamp)}` : ''}`
  );

const clock = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
};
const whenLabel = (ms: number) => {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleString('es-US', {
      timeZone: 'America/New_York',
      month: '2-digit',
      day: '2-digit',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
};
/** A file is fetched to this device only on a computer: from the phone the files stay on the Mac */
const isPhone = () => typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '');

const KIND_TITLE: Record<LangKind, string> = {
  thumbnail: 'Miniatura en otros idiomas',
  srt: 'Subtítulos .srt en otros idiomas',
  voice: 'Voz narrativa en otros idiomas',
};

export default function LanguageVersionsPanel({
  docId,
  kind,
  prepareBaseStem,
}: {
  docId: string;
  kind: LangKind;
  /**
   * Voice only: redoes the documentary's music and effects without the Spanish voice (the editor's "solo audio"
   * run, 1-2 minutes). The language's own button calls it first whenever that track is missing.
   */
  prepareBaseStem?: () => Promise<{ ok: boolean; message: string }>;
}) {
  const [status, setStatus] = useState<LangStatus | null>(null);
  const [loadError, setLoadError] = useState('');
  // Each language has its own format selector; all start on 16:9 and none follows the stage's selector
  const [rowFormat, setRowFormat] = useState<Record<string, Orientation>>({});
  const [thumbDrafts, setThumbDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [notice, setNotice] = useState('');
  // The language whose button is preparing the video's music and effects right now, and what the Mac says
  const [stemPrep, setStemPrep] = useState<{ lang: string; label: string } | null>(null);
  const docIdRef = useRef(docId);
  docIdRef.current = docId;

  const load = useCallback(async () => {
    const askedFor = docId;
    try {
      const resp = await fetch(langApi(`/api/lang-versions?docId=${encodeURIComponent(askedFor)}`), { cache: 'no-store' });
      const data = await resp.json().catch(() => null);
      if (docIdRef.current !== askedFor) return;
      if (!resp.ok || !data?.ok) {
        // No JSON at all: the request did not reach the Mac's server (its link changes when it restarts)
        setLoadError(
          data?.error
            ? `${data.error} Reintentando…`
            : 'La Mac todavía no responde por la conexión remota (se acaba de reiniciar o su enlace cambió). Reintentando solo cada pocos segundos…'
        );
        return;
      }
      setLoadError('');
      setStatus(data as LangStatus);
    } catch {
      if (docIdRef.current === askedFor) setLoadError('No se pudo hablar con la Mac. Comprueba que está encendida; se reintenta solo cada pocos segundos.');
    }
  }, [docId]);

  useEffect(() => {
    setStatus(null);
    setThumbDrafts({});
    setNotice('');
    void load();
  }, [docId, load]);

  // While a piece of this panel is being made, the Mac is asked every few seconds
  const anyRunning = Boolean(status?.languages.some((l) => l.jobs[kind]?.status === 'running' || l.jobs[kind]?.status === 'queued'));
  useEffect(() => {
    if (!anyRunning) return;
    const id = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(id);
  }, [anyRunning, load]);

  // A failed read is retried by itself: after the Mac restarts its remote link takes a while to come back
  useEffect(() => {
    if (!loadError) return;
    const id = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(id);
  }, [loadError, load]);

  const start = async (lang: LangRow, orientation: Orientation = 'horizontal') => {
    const key = `${lang.code}`;
    setBusy((b) => ({ ...b, [key]: true }));
    setNotice('');
    try {
      // One button for the whole audio: when the video's music and effects without the Spanish voice are not
      // kept yet (or belong to an older export), they are made first, and the voice and the mix follow.
      if (kind === 'voice' && status?.baseStemProblem && prepareBaseStem) {
        setStemPrep({ lang: lang.code, label: 'Preparando la música y los efectos del video (unos 8 minutos para un video de 20, una sola vez)…' });
        const poll = window.setInterval(async () => {
          try {
            const r = await fetch(langApi('/api/editor/render-status'), { cache: 'no-store' });
            const st = await r.json();
            if (st?.running && st.stageLabel) {
              setStemPrep((p) => (p ? { ...p, label: `${String(st.stageLabel)} ${Number(st.progressPct) > 0 ? `(${Math.round(Number(st.progressPct))}%)` : ''}` } : p));
            }
          } catch {}
        }, 1500);
        let prepared: { ok: boolean; message: string };
        try {
          prepared = await prepareBaseStem();
        } catch (e: any) {
          prepared = { ok: false, message: String(e?.message || e || 'No se pudo preparar la música y los efectos.') };
        } finally {
          window.clearInterval(poll);
          setStemPrep(null);
        }
        if (!prepared.ok) {
          // Nothing is recorded: a voice without its music and effects is not what this button is for
          setNotice(`⚠️ No se creó el audio en ${lang.name}: ${prepared.message || 'no se pudo preparar la música y los efectos del video.'}`);
          return;
        }
      }
      if (kind === 'thumbnail') {
        // The text written in the box is what the thumbnail will carry
        const draft = thumbDrafts[lang.code];
        if (typeof draft === 'string' && draft.trim() !== (lang.thumbText || '').trim()) {
          await fetch(langApi('/api/lang-versions/thumb-text'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ docId, lang: lang.code, text: draft }),
          });
        }
      }
      const resp = await fetch(langApi('/api/lang-versions/start'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, lang: lang.code, kind, orientation }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) setNotice(`⚠️ ${data?.error || 'La Mac no pudo empezar.'}`);
    } catch {
      setNotice('⚠️ No se pudo hablar con la Mac.');
    } finally {
      setBusy((b) => ({ ...b, [key]: false }));
      void load();
    }
  };

  const cancel = async (lang: LangRow) => {
    try {
      await fetch(langApi('/api/lang-versions/cancel'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, lang: lang.code, kind }),
      });
    } catch {}
    void load();
  };

  const saveThumbText = async (lang: LangRow) => {
    const draft = thumbDrafts[lang.code];
    if (typeof draft !== 'string' || draft.trim() === (lang.thumbText || '').trim()) return;
    try {
      await fetch(langApi('/api/lang-versions/thumb-text'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, lang: lang.code, text: draft }),
      });
    } catch {}
    void load();
  };

  const rows = (status?.languages || []).filter((l) => l.kinds.includes(kind));
  const base = status?.base || null;
  const needsBase = kind !== 'thumbnail';
  const blocked =
    !status ||
    !status.hasFolder ||
    (needsBase && !base) ||
    (kind === 'thumbnail' && !status.thumbSource);
  const extensionQuiet = status ? status.extensionSeenAgoMs === null || status.extensionSeenAgoMs > 90000 : false;

  return (
    <div className="bg-[#14120f] border border-sky-500/30 rounded-2xl p-5 space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <h3 className="text-base font-bold text-sky-300">🌍 {KIND_TITLE[kind]} (YouTube)</h3>
          <p className="text-[11px] text-slate-400 mt-0.5 leading-snug max-w-3xl">
            El español es el del documental y es el único que usan el editor y el video exportado. Aquí cada idioma se crea
            a mano, uno por uno, como archivo aparte para subirlo a YouTube. Se guarda en la carpeta{' '}
            <strong className="text-slate-200">08_Idiomas</strong> del documental en la Mac.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-bold cursor-pointer shrink-0"
        >
          🔄 Actualizar
        </button>
      </div>

      {loadError && (
        <div className="px-3 py-2 rounded-xl text-xs font-semibold border bg-amber-950/70 border-amber-500/60 text-amber-200">
          ⚠️ {loadError}
        </div>
      )}
      {status && !status.hasFolder && (
        <div className="px-3 py-2 rounded-xl text-xs font-semibold border bg-amber-950/70 border-amber-500/60 text-amber-200">
          ⚠️ Este documental no tiene su carpeta en la Mac; elígela primero en la Etapa 1.
        </div>
      )}

      {needsBase && status && (
        <div
          className={`px-3 py-2 rounded-xl text-[11px] border leading-snug ${
            base ? 'bg-slate-950/80 border-slate-800 text-slate-300' : 'bg-amber-950/70 border-amber-500/60 text-amber-200 font-semibold'
          }`}
        >
          {base ? (
            <>
              ⏱️ Mismos tiempos que el español: se toman de <strong className="text-sky-200">{base.fileName}</strong> (del video
              exportado el {whenLabel(base.mtimeMs)}): {base.cues} subtítulos, {base.sentences} frases, hasta el minuto{' '}
              {clock(base.endSec)}
              {base.hookLines > 0 ? `, con las ${base.hookLines} líneas del gancho de apertura delante` : ''}.
              {kind === 'voice' && (
                <>
                  {' '}
                  La voz se graba en <strong className="text-sky-200">{base.voiceBlocks || base.segments} grabaciones</strong>{' '}
                  (hasta 6 párrafos seguidos en cada una) y cada grabación se coloca en el segundo donde empieza su primer
                  párrafo en español, así el audio dura lo mismo que el video y el reloj se vuelve a clavar en cada grabación.
                  Cada una gasta una de la cuota diaria de voz (la misma del español).{' '}
                  <span className="text-emerald-300">
                    El botón de cada idioma hace el <strong>audio completo para YouTube</strong> de una vez: la voz traducida
                    mezclada con la música y los efectos del video exportado (YouTube reemplaza todo el audio, no solo la voz).
                    {status?.baseStemProblem
                      ? ' La primera vez prepara antes la música y los efectos del video (unos 8 minutos para un video de 20, sin volver a exportarlo ni tocarlo).'
                      : ''}
                  </span>
                </>
              )}
            </>
          ) : (
            <>⚠️ {status.baseError}</>
          )}
        </div>
      )}

      {kind === 'thumbnail' && status && (
        <div className="space-y-2">
          <div className="px-3 py-2 rounded-xl text-[11px] border bg-slate-950/80 border-slate-800 text-slate-300 leading-snug">
            🖼️ Gemini toma la miniatura oficial en español y le cambia solo el texto (
            <strong className="text-amber-300">{status.thumbSource ? status.thumbSource.replace(/\n/g, ' / ') : 'sin texto'}</strong>
            ) por su traducción; después se le ponen el logo y el sello como a la oficial. Puedes corregir la traducción en su
            casilla antes de crearla.
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {!status.officialThumb.horizontal && !status.officialThumb.vertical && (
              <span className="text-[11px] text-amber-300 font-semibold">
                ⚠️ Falta la miniatura oficial en español: créala primero.
              </span>
            )}
            {!status.thumbSource && (
              <span className="text-[11px] text-amber-300 font-semibold">⚠️ Falta el «Texto en Pantalla» de la miniatura.</span>
            )}
          </div>
        </div>
      )}

      {status && extensionQuiet && (
        <div className="px-3 py-2 rounded-xl text-[11px] border bg-slate-950/80 border-slate-800 text-slate-400 leading-snug">
          ℹ️ La traducción{kind === 'thumbnail' ? ' y la imagen las hace' : ' la hace'} Gemini Web en el Chrome de la Mac (abre una
          pestaña sola y la cierra). Ahora mismo la extensión no da señales: abre Chrome en la Mac con Huellas Master antes de
          crear.
        </div>
      )}

      {notice && (
        <div className="px-3 py-2 rounded-xl text-xs font-semibold border bg-amber-950/70 border-amber-500/60 text-amber-200">{notice}</div>
      )}

      <div className="space-y-2">
        {!status && !loadError && <div className="text-xs text-slate-400">Leyendo el estado en la Mac…</div>}
        {kind === 'srt' && base && (
          <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 min-w-0 flex-wrap">
              <span className="text-sm font-extrabold text-slate-100">Español</span>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">es</span>
              <span className="text-[10px] px-2 py-0.5 rounded-full font-black uppercase bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                ✓ El del video
              </span>
              <span className="text-[11px] text-slate-400">{base.cues} subtítulos · de él salen los tiempos de los demás</span>
            </div>
            {!isPhone() && (
              <a
                href={langFileUrl(docId, 'es', 'srt', { download: true })}
                className="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-black cursor-pointer"
              >
                ⬇️ Descargar
              </a>
            )}
          </div>
        )}
        {rows.map((lang) => {
          const job = lang.jobs[kind];
          const running = job?.status === 'running' || job?.status === 'queued';
          const fmt = THUMB_FORMATS.find((f) => f.o === (rowFormat[lang.code] || 'horizontal')) || THUMB_FORMATS[0];
          const file = kind === 'srt' ? lang.srt : kind === 'voice' ? lang.voice : lang.thumbnail[fmt.o];
          const pct = job && job.total > 0 ? Math.round((Math.min(job.done, job.total) / job.total) * 100) : 0;
          const preparingStem = stemPrep?.lang === lang.code;
          // (the voice's piece is the full audio: a voice still waiting for its music and effects is not finished)
          const voiceWithoutMix = kind === 'voice' && Boolean(lang.voice) && !lang.mix;
          const draft = thumbDrafts[lang.code];
          const thumbValue = typeof draft === 'string' ? draft : lang.thumbText;
          return (
            <div key={lang.code} className="bg-slate-950/80 border border-slate-800 rounded-xl p-3 space-y-2">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                  <span className="text-sm font-extrabold text-slate-100">{lang.name}</span>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">{lang.code}</span>
                  {voiceWithoutMix ? (
                    <span className="text-[10px] px-2 py-0.5 rounded-full font-black uppercase bg-amber-500/20 text-amber-300 border border-amber-500/40">
                      Solo la voz · falta la mezcla
                    </span>
                  ) : file ? (
                    <span className="text-[10px] px-2 py-0.5 rounded-full font-black uppercase bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                      ✓ {kind === 'thumbnail' ? `${fmt.label} creada` : 'Creado'} {whenLabel(file.mtimeMs)}
                    </span>
                  ) : (
                    <span className="text-[10px] px-2 py-0.5 rounded-full font-black uppercase bg-slate-800 text-slate-400 border border-slate-700">
                      {kind === 'thumbnail' ? `${fmt.label} sin crear` : 'Sin crear'}
                    </span>
                  )}
                  {kind === 'srt' && lang.srt && (
                    <span className="text-[11px] text-slate-400">{lang.srt.cues} subtítulos</span>
                  )}
                  {kind === 'voice' && lang.voice && (
                    <span className="text-[11px] text-slate-400">
                      {clock(lang.voice.durationSec)}
                      {lang.voice.videoDurationSec > 0 ? ' (lo que dura el video)' : ''}
                      {lang.voice.spedUp > 0 ? ` · ${lang.voice.spedUp} tramo(s) algo más rápidos para caber` : ''}
                      {lang.voice.maxLateSec > 0.4 ? ` · retraso máximo ${lang.voice.maxLateSec.toFixed(1)} s` : ''}
                    </span>
                  )}
                  {((kind === 'srt' && lang.srt?.stale) || (kind === 'voice' && lang.voice?.stale)) && (
                    <span className="text-[11px] text-amber-300 font-semibold">⚠️ el video se exportó de nuevo después: vuelve a crearlo</span>
                  )}
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  {kind === 'thumbnail' && (
                    <div className="flex items-center rounded-lg overflow-hidden border border-slate-700" role="group" aria-label={`Formato de la miniatura en ${lang.name}`}>
                      {THUMB_FORMATS.map((f) => (
                        <button
                          key={f.o}
                          type="button"
                          disabled={running}
                          aria-pressed={fmt.o === f.o}
                          onClick={() => setRowFormat((r) => ({ ...r, [lang.code]: f.o }))}
                          className={`px-2.5 py-1.5 text-xs font-extrabold cursor-pointer disabled:cursor-not-allowed ${
                            fmt.o === f.o ? 'bg-amber-500 text-slate-950' : 'bg-slate-900 text-amber-200 hover:bg-slate-800'
                          }`}
                        >
                          {f.o === 'horizontal' ? 'Horizontal' : 'Vertical'} {f.label}
                        </button>
                      ))}
                    </div>
                  )}
                  {running ? (
                    <button
                      type="button"
                      onClick={() => void cancel(lang)}
                      className="px-3 py-1.5 rounded-lg bg-rose-950/60 hover:bg-rose-900/70 text-rose-300 border border-rose-500/30 text-xs font-bold cursor-pointer"
                    >
                      ⏹️ Cancelar
                    </button>
                  ) : kind === 'thumbnail' ? (
                    <button
                      type="button"
                      disabled={blocked || !status?.officialThumb[fmt.o] || Boolean(busy[lang.code])}
                      onClick={() => void start(lang, fmt.o)}
                      className="px-3 py-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-black cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                      title={
                        status?.officialThumb[fmt.o]
                          ? `Crea la miniatura ${fmt.name} (${fmt.label}) en ${lang.name} a partir de la oficial en español`
                          : `Falta la miniatura oficial ${fmt.name} (${fmt.label}) en español: créala primero`
                      }
                    >
                      {file ? '🔁 Volver a crear la miniatura' : '🖼️ Crear miniatura'} {fmt.label}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={blocked || Boolean(busy[lang.code]) || Boolean(stemPrep)}
                      onClick={() => void start(lang)}
                      className="px-3 py-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-black cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                      title={
                        kind === 'voice' && base
                          ? `Un solo paso: ${status?.baseStemProblem ? 'prepara la música y los efectos del video, ' : ''}graba las ${lang.voiceCallsLeft} grabación(es) de voz que faltan (las ya hechas se reutilizan) y lo mezcla todo en el archivo para YouTube`
                          : undefined
                      }
                    >
                      {kind === 'srt'
                        ? file
                          ? '🔁 Volver a crear el .srt'
                          : '✨ Crear .srt'
                        : kind === 'voice'
                          ? preparingStem
                            ? '⏳ Preparando música y efectos…'
                            : `${lang.mix ? '🔁 Volver a crear el audio completo' : '🎧 Crear audio completo'}${base && lang.voiceCallsLeft > 0 ? ` (${lang.voiceCallsLeft} grabaciones de voz)` : ''}`
                          : ''}
                    </button>
                  )}
                  {kind === 'voice' && lang.mix && !isPhone() && (
                    <a
                      href={langFileUrl(docId, lang.code, 'mix', { download: true })}
                      className="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-black cursor-pointer"
                      title="La voz traducida con la música y los efectos del video: es el archivo que se sube a YouTube como pista de audio"
                    >
                      ⬇️ Audio completo (YouTube)
                    </a>
                  )}
                  {kind === 'thumbnail' && file && !isPhone() && (
                    <a
                      href={langFileUrl(docId, lang.code, 'thumbnail', { orientation: fmt.o, download: true })}
                      className="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-black cursor-pointer"
                    >
                      ⬇️ Descargar {fmt.label}
                    </a>
                  )}
                  {kind !== 'thumbnail' && file && !isPhone() && (
                    <a
                      href={langFileUrl(docId, lang.code, kind, { download: true })}
                      className={
                        kind === 'voice' && lang.mix
                          ? 'px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-emerald-500/30 text-xs font-bold cursor-pointer'
                          : 'px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-black cursor-pointer'
                      }
                    >
                      {kind === 'voice' ? '⬇️ Solo voz' : '⬇️ Descargar'}
                    </a>
                  )}
                </div>
              </div>

              {kind === 'thumbnail' && (
                <div className="flex items-start gap-3 flex-wrap">
                  <div className="flex-1 min-w-[220px]">
                    <label className="block text-[10px] text-slate-400 mb-0.5">
                      Texto en la imagen en {lang.name} (vacío = lo traduce Gemini al crear):
                    </label>
                    <textarea
                      rows={2}
                      dir={lang.rtl ? 'rtl' : 'ltr'}
                      value={thumbValue}
                      onChange={(e) => setThumbDrafts((d) => ({ ...d, [lang.code]: e.target.value }))}
                      onBlur={() => void saveThumbText(lang)}
                      placeholder={status?.thumbSource || ''}
                      className="w-full bg-slate-950 border border-slate-700 focus:border-sky-400 rounded-lg px-3 py-2 text-xs font-bold text-amber-300 outline-none resize-y leading-snug"
                    />
                  </div>
                  {file && (
                    <a
                      href={langFileUrl(docId, lang.code, 'thumbnail', { orientation: fmt.o, stamp: file.mtimeMs })}
                      target="_blank"
                      rel="noreferrer"
                      className="shrink-0"
                      title={`Abrir la miniatura ${fmt.label} a tamaño completo`}
                    >
                      <img
                        src={langFileUrl(docId, lang.code, 'thumbnail', { orientation: fmt.o, preview: true, stamp: file.mtimeMs })}
                        alt={`Miniatura ${fmt.label} en ${lang.name}`}
                        className={`${fmt.o === 'vertical' ? 'h-40' : 'h-24'} rounded-lg border border-slate-700 object-contain bg-black`}
                      />
                    </a>
                  )}
                </div>
              )}

              {kind === 'voice' && lang.voice && !running && (
                <div className="space-y-1">
                  <div className="text-[10px] text-slate-400">
                    {lang.mix
                      ? '🔊 Audio completo (voz + música y efectos del video):'
                      : '🔊 Por ahora solo la voz: falta mezclarla con la música y los efectos. Pulsa «Crear audio completo» (no vuelve a grabar la voz).'}
                  </div>
                  <audio
                    controls
                    preload="none"
                    src={
                      lang.mix
                        ? langFileUrl(docId, lang.code, 'mix', { stamp: lang.mix.mtimeMs })
                        : langFileUrl(docId, lang.code, 'voice', { stamp: lang.voice.mtimeMs })
                    }
                    className="w-full h-9"
                  />
                </div>
              )}

              {job && (running || job.status === 'error' || job.status === 'cancelled') && (
                <div
                  className={`rounded-lg px-3 py-2 text-[11px] border leading-snug ${
                    job.status === 'error'
                      ? 'bg-rose-950/50 border-rose-500/40 text-rose-200'
                      : job.status === 'cancelled'
                        ? 'bg-slate-900 border-slate-700 text-slate-400'
                        : 'bg-sky-950/40 border-sky-500/30 text-sky-200'
                  }`}
                >
                  {job.status === 'error' ? (
                    <>⚠️ {job.error}</>
                  ) : job.status === 'cancelled' ? (
                    <>Cancelado. Lo ya hecho se conserva y se reutiliza al volver a pulsar.</>
                  ) : (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2">
                        <div className="w-3.5 h-3.5 rounded-full border-2 border-sky-300 border-t-transparent animate-spin shrink-0" />
                        <span className="font-semibold">{job.step}</span>
                      </div>
                      {job.total > 0 && (
                        <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                          <div className="h-full bg-sky-400 transition-all" style={{ width: `${pct}%` }} />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {preparingStem && (
                <div className="px-3 py-2 rounded-lg text-[11px] border bg-sky-950/40 border-sky-500/30 text-sky-200 flex items-center gap-2">
                  <div className="w-3.5 h-3.5 rounded-full border-2 border-sky-300 border-t-transparent animate-spin shrink-0" />
                  <span className="font-semibold">{stemPrep?.label}</span>
                </div>
              )}

              {file && lang.folder && (
                <div className="text-[10px] text-slate-500 break-all">
                  📁 En la Mac: {lang.folder}/{file.name}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
