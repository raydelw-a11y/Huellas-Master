import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  getMediaBridgeSnapshot,
  getOrderedMediaBridgeBases,
  isLocalMediaRuntimeOrigin,
  withTunnelAccessParam,
} from '../utils/mediaBridge';

// Etapa 11 — Idiomas (YouTube). Everything a documentary needs in another language, one card per language:
// title and description, thumbnail, subtitles file and the full audio (translated voice over the video's music
// and effects). Spanish is the documentary itself and stays in its own stages; these are extra files, made by
// hand one piece at a time and kept on the Mac in the documentary's 08_Idiomas/<language> folder. They never
// enter the editor or the exported video.
// The Mac does all the work (server/langVersions.ts): this screen only asks and shows, so it is the same on
// the iPhone.

type LangKind = 'seo' | 'thumbnail' | 'srt' | 'voice';
type Orientation = 'horizontal' | 'vertical';
/**
 * The language as YouTube Studio names it in its language list (12/13/2026), so it is found there at once. Kept on
 * the page: changing it needs no server restart.
 */
const YOUTUBE_LANG_NAME: Record<string, string> = {
  en: 'English (United States)',
  es: 'Spanish (United States)',
  pt: 'Portuguese (Brazil)',
  ar: 'Arabic',
  hi: 'Hindi',
  id: 'Indonesian',
  ja: 'Japanese',
  fr: 'French (France)',
  de: 'German (Germany)',
  pl: 'Polish',
  it: 'Italian',
  zh: 'Chinese (Taiwan)',
  ko: 'Korean',
  ru: 'Russian',
  tr: 'Turkish',
  vi: 'Vietnamese',
  bn: 'Bangla',
  ur: 'Urdu',
  th: 'Thai',
  ta: 'Tamil',
  te: 'Telugu',
  uk: 'Ukrainian',
  fil: 'Filipino',
};

const THUMB_FORMATS: Array<{ o: Orientation; label: string; name: string }> = [
  { o: 'horizontal', label: '16:9', name: 'horizontal' },
  { o: 'vertical', label: '9:16', name: 'vertical' },
];
/** YouTube's limit for a title */
const TITLE_MAX = 100;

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
  /** YouTube dubs and translates it by itself (English documentaries); older servers do not send it */
  youtubeAuto?: boolean;
  /** Which one it is in YouTube's language menu (Chinese: «Chinese (Taiwan)»); older servers do not send it */
  youtubeName?: string;
  folder: string;
  translated: number;
  seo: { title: string; description: string; at: number; edited: boolean; stale: boolean; fileName: string } | null;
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
  /** What is made does not carry the channel's official slogan ('' = it does; older servers do not send it) */
  sloganWarning?: string;
  voiceCallsLeft: number;
  thumbText: string;
  thumbnail: { horizontal: LangFileInfo | null; vertical: LangFileInfo | null };
  jobs: Partial<Record<LangKind, LangJobInfo | null>>;
}
/** «Crear todo» / «Retomar»: one piece of one language in the list */
interface BatchStepInfo {
  lang: string;
  kind: LangKind;
  orientation: Orientation;
  status: 'pending' | 'running' | 'done' | 'error' | 'skipped';
  error: string;
  note: string;
}
interface LangBatchInfo {
  mode: 'all' | 'resume';
  status: 'running' | 'done' | 'stopped' | 'error';
  createdAt: number;
  finishedAt: number;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  steps: BatchStepInfo[];
  stem: 'not_needed' | 'waiting' | 'ready' | 'failed';
  stemMessage: string;
  stopReason: string;
}
const KIND_LABEL: Record<LangKind, string> = {
  seo: 'Título y descripción',
  thumbnail: 'Miniatura',
  srt: 'Subtítulos',
  voice: 'Audio completo',
};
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
    /** The clock is the montage's own (sent by the editor, or left by the last export / solo audio run) */
    fromMontage?: boolean;
    totalSec?: number;
  } | null;
  baseError: string;
  /** '' = the music and effects without the Spanish voice of this montage are kept */
  baseStemProblem?: string;
  /** The kept music and effects are of a montage that is not the exported video's (what differs) */
  stemDiffersFromExport?: string;
  thumbSource: string;
  seoSource?: { title: string; descriptionChars: number };
  spanishFiles?: { srt: string; thumbnails: string[] } | null;
  officialThumb: { horizontal: boolean; vertical: boolean };
  extensionSeenAgoMs: number | null;
  /** The last «Crear todo» / «Retomar» of this documentary (older servers do not send it) */
  batch?: LangBatchInfo | null;
  /** The documentary's own language ('en': an English documentary, Spanish is then one of the versions). */
  primaryLanguage?: 'es' | 'en';
  /** false for new documentaries: «Crear todo» makes no per-language thumbnail. */
  autoThumbnails?: boolean;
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
const isRunning = (j: LangJobInfo | null | undefined) => j?.status === 'running' || j?.status === 'queued';

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

const BTN_MAKE =
  'px-3 py-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-black cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed';
const BTN_GET = 'px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-black cursor-pointer';
const BTN_SOFT =
  'px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed';
const BTN_STOP = 'px-3 py-1.5 rounded-lg bg-rose-950/60 hover:bg-rose-900/70 text-rose-300 border border-rose-500/30 text-xs font-bold cursor-pointer';

function JobBox({ job }: { job: LangJobInfo | null | undefined }) {
  if (!job || !(isRunning(job) || job.status === 'error' || job.status === 'cancelled')) return null;
  const pct = job.total > 0 ? Math.round((Math.min(job.done, job.total) / job.total) * 100) : 0;
  return (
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
  );
}

/** One piece of a language (title and description, thumbnail, subtitles, audio) */
function Piece({ title, state, children }: { title: string; state: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-3 space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-xs font-extrabold text-slate-100">{title}</span>
        {state}
      </div>
      {children}
    </div>
  );
}
const Chip = ({ tone, children }: { tone: 'done' | 'todo' | 'warn' | 'busy'; children: React.ReactNode }) => (
  <span
    className={`text-[10px] px-2 py-0.5 rounded-full font-black uppercase border ${
      tone === 'done'
        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
        : tone === 'warn'
          ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
          : tone === 'busy'
            ? 'bg-sky-500/20 text-sky-300 border-sky-500/40'
            : 'bg-slate-800 text-slate-400 border-slate-700'
    }`}
  >
    {children}
  </span>
);

export default function LanguagesStage({
  docId,
  prepareBaseStem,
  prepareBaseTiming,
}: {
  docId: string;
  /**
   * Sends the montage the editor has now to the Mac as the clock of subtitles and audio (with the gancho when it
   * is on), so nothing here needs the video to be exported. Called before every subtitles or audio piece.
   */
  prepareBaseTiming?: () => Promise<{ ok: boolean; message: string }>;
  /**
   * Redoes the documentary's music and effects without the Spanish voice (the editor's "solo audio" run). The
   * audio button of a language calls it first whenever that track is missing.
   */
  prepareBaseStem?: () => Promise<{ ok: boolean; message: string }>;
}) {
  const [status, setStatus] = useState<LangStatus | null>(null);
  const [loadError, setLoadError] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // English documentaries: the languages we make («To Do») or the ones YouTube makes by itself («YouTube Auto»)
  const [group, setGroup] = useState<'todo' | 'auto'>('todo');
  // Each language has its own thumbnail format; all start on 16:9
  const [rowFormat, setRowFormat] = useState<Record<string, Orientation>>({});
  const [thumbDrafts, setThumbDrafts] = useState<Record<string, string>>({});
  const [seoDrafts, setSeoDrafts] = useState<Record<string, { title?: string; description?: string }>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [notices, setNotices] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState('');
  // The language whose audio button is preparing the video's music and effects right now, and what the Mac says
  const [stemPrep, setStemPrep] = useState<{ lang: string; label: string } | null>(null);
  // «Crear todo» / «Retomar»: the page is preparing it (montage times, music and effects) and what it says
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchNotice, setBatchNotice] = useState('');
  const docIdRef = useRef(docId);
  docIdRef.current = docId;

  const load = useCallback(async (): Promise<LangStatus | null> => {
    const askedFor = docId;
    try {
      const resp = await fetch(langApi(`/api/lang-versions?docId=${encodeURIComponent(askedFor)}`), { cache: 'no-store' });
      const data = await resp.json().catch(() => null);
      if (docIdRef.current !== askedFor) return null;
      if (!resp.ok || !data?.ok) {
        // No JSON at all: the request did not reach the Mac's server (its link changes when it restarts)
        setLoadError(
          data?.error
            ? `${data.error} Reintentando…`
            : 'La Mac todavía no responde por la conexión remota (se acaba de reiniciar o su enlace cambió). Reintentando solo cada pocos segundos…'
        );
        return null;
      }
      setLoadError('');
      setStatus(data as LangStatus);
      return data as LangStatus;
    } catch {
      if (docIdRef.current === askedFor) setLoadError('No se pudo hablar con la Mac. Comprueba que está encendida; se reintenta solo cada pocos segundos.');
      return null;
    }
  }, [docId]);

  /**
   * Subtitles and audio follow the montage the editor has now (not the last exported video): it is sent to the
   * Mac first. Answers the fresh state, or null when there is no clock to work with.
   */
  const refreshBaseTiming = async (code: string): Promise<LangStatus | null> => {
    if (!prepareBaseTiming) return status;
    setNotice(code, '⏱️ Tomando los tiempos del montaje actual del editor…');
    let r: { ok: boolean; message: string };
    try {
      r = await prepareBaseTiming();
    } catch (e: any) {
      r = { ok: false, message: String(e?.message || e || 'No se pudieron tomar los tiempos del montaje.') };
    }
    const fresh = (await load()) || status;
    if (!r.ok) {
      if (!fresh?.base) {
        setNotice(code, `⚠️ ${r.message}`);
        return null;
      }
      setNotice(code, `⚠️ No se pudieron tomar los tiempos del montaje actual (${r.message}); se usan los últimos guardados.`);
    } else {
      setNotice(code, '');
    }
    return fresh;
  };

  useEffect(() => {
    setStatus(null);
    setThumbDrafts({});
    setSeoDrafts({});
    setNotices({});
    setOpen({});
    setBatchNotice('');
    void load();
  }, [docId, load]);

  // While any piece is being made, the Mac is asked every few seconds
  const anyRunning =
    status?.batch?.status === 'running' ||
    Boolean(status?.languages.some((l) => Object.values(l.jobs || {}).some((j) => isRunning(j))));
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

  const post = (pathname: string, body: Record<string, any>) =>
    fetch(langApi(pathname), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const setNotice = (code: string, text: string) => setNotices((n) => ({ ...n, [code]: text }));

  const saveThumbText = async (lang: LangRow) => {
    const draft = thumbDrafts[lang.code];
    if (typeof draft !== 'string' || draft.trim() === (lang.thumbText || '').trim()) return;
    try {
      await post('/api/lang-versions/thumb-text', { docId, lang: lang.code, text: draft });
    } catch {}
    void load();
  };

  const saveSeoText = async (lang: LangRow) => {
    const draft = seoDrafts[lang.code];
    if (!draft || !lang.seo) return;
    const title = typeof draft.title === 'string' ? draft.title : lang.seo.title;
    const description = typeof draft.description === 'string' ? draft.description : lang.seo.description;
    if (title.trim() === lang.seo.title.trim() && description.trim() === lang.seo.description.trim()) return;
    try {
      const resp = await post('/api/lang-versions/seo-text', { docId, lang: lang.code, title, description });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) setNotice(lang.code, `⚠️ ${data?.error || 'La Mac no pudo guardar el texto.'}`);
      else setSeoDrafts((d) => ({ ...d, [lang.code]: {} }));
    } catch {
      setNotice(lang.code, '⚠️ No se pudo hablar con la Mac; el texto corregido no se guardó.');
    }
    void load();
  };

  const start = async (lang: LangRow, kind: LangKind, orientation: Orientation = 'horizontal') => {
    const key = `${lang.code}|${kind}`;
    setBusy((b) => ({ ...b, [key]: true }));
    setNotice(lang.code, '');
    try {
      let current = status;
      if (kind === 'srt' || kind === 'voice') {
        current = await refreshBaseTiming(lang.code);
        if (!current?.base) return;
      }
      // One button for the whole audio: when this montage's music and effects without the Spanish voice are not
      // kept yet (or belong to another montage), they are made first, and the voice and the mix follow.
      if (kind === 'voice' && current?.baseStemProblem && prepareBaseStem) {
        const stopWatching = watchStemPrep(lang.code, 'Preparando la música y los efectos del montaje actual (unos 8 minutos para un video de 20, una sola vez)…');
        let prepared: { ok: boolean; message: string };
        try {
          prepared = await prepareBaseStem();
        } catch (e: any) {
          prepared = { ok: false, message: String(e?.message || e || 'No se pudo preparar la música y los efectos.') };
        } finally {
          stopWatching();
        }
        if (!prepared.ok) {
          // Nothing is recorded: a voice without its music and effects is not what this button is for
          setNotice(lang.code, `⚠️ No se creó el audio en ${lang.name}: ${prepared.message || 'no se pudo preparar la música y los efectos del video.'}`);
          return;
        }
      }
      if (kind === 'thumbnail') {
        // The text written in the box is what the thumbnail will carry
        const draft = thumbDrafts[lang.code];
        if (typeof draft === 'string' && draft.trim() !== (lang.thumbText || '').trim()) {
          await post('/api/lang-versions/thumb-text', { docId, lang: lang.code, text: draft });
        }
      }
      const resp = await post('/api/lang-versions/start', { docId, lang: lang.code, kind, orientation });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) setNotice(lang.code, `⚠️ ${data?.error || 'La Mac no pudo empezar.'}`);
      else if (kind === 'seo') setSeoDrafts((d) => ({ ...d, [lang.code]: {} }));
    } catch {
      setNotice(lang.code, '⚠️ No se pudo hablar con la Mac.');
    } finally {
      setBusy((b) => ({ ...b, [key]: false }));
      void load();
    }
  };

  const cancel = async (lang: LangRow, kind: LangKind) => {
    try {
      await post('/api/lang-versions/cancel', { docId, lang: lang.code, kind });
    } catch {}
    void load();
  };

  /** Follows the editor's «solo audio» run on the Mac while the music and effects without voice are made */
  const watchStemPrep = (lang: string, firstLabel: string) => {
    setStemPrep({ lang, label: firstLabel });
    const poll = window.setInterval(async () => {
      try {
        const r = await fetch(langApi('/api/editor/render-status'), { cache: 'no-store' });
        const st = await r.json();
        if (st?.running && st.stageLabel) {
          setStemPrep((p) => (p ? { ...p, label: `${String(st.stageLabel)} ${Number(st.progressPct) > 0 ? `(${Math.round(Number(st.progressPct))}%)` : ''}` } : p));
        }
      } catch {}
    }, 1500);
    return () => {
      window.clearInterval(poll);
      setStemPrep(null);
    };
  };

  /**
   * «Crear todo» (mode 'all'): every piece of every language, again. «Retomar» (mode 'resume'): only what is not
   * made and up to date, going on from where the last run stopped. The Mac does the work (it keeps going with this
   * page closed); the page only sends the montage's times first and, when they are missing, makes the music and
   * effects without the Spanish voice (the voices wait for them on the Mac).
   */
  const runAll = async (mode: 'all' | 'resume') => {
    if (mode === 'all') {
      const made = todoRows.reduce(
        (n, l) =>
          n +
          (l.seo ? 1 : 0) +
          (autoThumbnails && (l.thumbnail.horizontal || l.thumbnail.vertical) ? 1 : 0) +
          (l.srt ? 1 : 0) +
          (l.mix ? 1 : 0),
        0
      );
      if (
        made > 0 &&
        !window.confirm(
          `Ya hay ${made} pieza(s) hechas. «Crear todo» las vuelve a crear todas: el título y la descripción y las miniaturas se piden otra vez a Gemini (un título corregido a mano se conserva); las traducciones de los subtítulos y las grabaciones de voz ya hechas se reutilizan. Para hacer solo lo que falta, usa «Retomar». ¿Crear todo de nuevo?`
        )
      ) {
        return;
      }
    }
    setBatchBusy(true);
    setBatchNotice('');
    try {
      let current = status;
      // Subtitles and audio follow the montage the editor has now
      if (prepareBaseTiming && rows.some((l) => l.kinds.includes('srt') || l.kinds.includes('voice'))) {
        setBatchNotice('⏱️ Tomando los tiempos del montaje actual del editor…');
        let r: { ok: boolean; message: string };
        try {
          r = await prepareBaseTiming();
        } catch (e: any) {
          r = { ok: false, message: String(e?.message || e || 'No se pudieron tomar los tiempos del montaje.') };
        }
        current = (await load()) || current;
        setBatchNotice(
          r.ok
            ? ''
            : current?.base
              ? `⚠️ No se pudieron tomar los tiempos del montaje actual (${r.message}); se usan los últimos guardados.`
              : `⚠️ Sin los tiempos del montaje (${r.message}): los subtítulos y el audio se saltan; lo demás se hace igual.`
        );
      }
      const stemPending = Boolean(current?.base && current?.baseStemProblem && prepareBaseStem);
      const orientations = Object.fromEntries(rows.map((l) => [l.code, rowFormat[l.code] || 'horizontal']));
      const resp = await post('/api/lang-versions/batch/start', { docId, mode, orientations, stemPending });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) {
        setBatchNotice(`⚠️ ${data?.error || 'La Mac no pudo empezar.'}`);
        return;
      }
      if (data.nothingToDo) {
        setBatchNotice('✓ Todo está hecho y al día en todos los idiomas: no queda nada que retomar.');
        return;
      }
      if (data.already) {
        setBatchNotice('La Mac ya está creando todo; abajo se ve por dónde va.');
        return;
      }
      void load();
      if (stemPending && prepareBaseStem) {
        // The voices wait on the Mac until this ends; everything else is already being made
        const stopWatching = watchStemPrep('*', 'Preparando la música y los efectos del montaje actual para el audio (unos 8 minutos para un video de 20, una sola vez)…');
        let prepared: { ok: boolean; message: string };
        try {
          prepared = await prepareBaseStem();
        } catch (e: any) {
          prepared = { ok: false, message: String(e?.message || e || 'No se pudo preparar la música y los efectos.') };
        } finally {
          stopWatching();
        }
        try {
          await post('/api/lang-versions/batch/stem', { docId, ok: prepared.ok, message: prepared.message });
        } catch {}
        if (!prepared.ok) {
          setBatchNotice(
            `⚠️ La música y los efectos sin voz no se pudieron preparar (${prepared.message || 'error'}): las voces se graban igual y el audio completo se mezcla al pulsar «Retomar».`
          );
        }
      }
    } catch {
      setBatchNotice('⚠️ No se pudo hablar con la Mac.');
    } finally {
      setBatchBusy(false);
      void load();
    }
  };

  const stopAll = async () => {
    try {
      await post('/api/lang-versions/batch/stop', { docId });
    } catch {}
    void load();
  };

  // Nothing is downloaded and no folder is opened: the Mac writes the Spanish pieces into their folder and says where
  const reveal = async (code: string, kind: LangKind | 'mix', orientation?: Orientation) => {
    setNotice(code, '');
    // The Spanish subtitles too: those of the montage the editor has now
    if (code === original.code && kind === 'srt' && !(await refreshBaseTiming(code))?.base) return;
    try {
      const resp = await post('/api/lang-versions/reveal', { docId, lang: code, kind, orientation });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) setNotice(code, `⚠️ ${data?.error || 'La Mac no pudo mostrar el archivo.'}`);
      else setNotice(code, `✓ Guardado en su carpeta en la Mac: ${data.path}`);
    } catch {
      setNotice(code, '⚠️ No se pudo hablar con la Mac.');
    }
  };

  const copy = async (key: string, text: string) => {
    if (await copyText(text)) {
      setCopied(key);
      window.setTimeout(() => setCopied((c) => (c === key ? '' : c)), 1800);
    }
  };

  const base = status?.base || null;
  const rows = status?.languages || [];
  const autoRows = rows.filter((l) => l.youtubeAuto);
  const todoRows = rows.filter((l) => !l.youtubeAuto);
  const hasGroups = autoRows.length > 0;
  const shownRows = hasGroups ? (group === 'auto' ? autoRows : todoRows) : rows;
  const extensionQuiet = status ? status.extensionSeenAgoMs === null || status.extensionSeenAgoMs > 90000 : false;
  const seoReady = Boolean(status?.seoSource?.title && (status?.seoSource?.descriptionChars || 0) > 0);
  const allOpen = shownRows.length > 0 && shownRows.every((l) => open[l.code]);
  const batch = status?.batch || null;
  const batchRunning = batch?.status === 'running';
  const langName = (code: string) => YOUTUBE_LANG_NAME[code] || rows.find((l) => l.code === code)?.name || code;
  // The documentary's own language (Spanish, or English for English documentaries)
  // (name: as YouTube Studio lists it and as its folder is named; prose: the word inside Spanish sentences)
  const original =
    status?.primaryLanguage === 'en'
      ? { code: 'en', name: 'English', prose: 'inglés', label: YOUTUBE_LANG_NAME.en }
      : { code: 'es', name: 'Spanish', prose: 'español', label: 'Spanish' };
  const autoThumbnails = status?.autoThumbnails !== false;

  return (
    <div className="bg-[#14120f] border border-sky-500/30 rounded-2xl p-5 space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <h3 className="text-base font-bold text-sky-300">🌍 Idiomas para YouTube</h3>
          <p className="text-[11px] text-slate-400 mt-0.5 leading-snug max-w-3xl">
            El {original.prose} es el del documental y es el único que usan el editor y el video exportado. Aquí está todo lo demás,
            ordenado por idioma: título y descripción, miniatura, subtítulos y audio. Cada pieza se crea a mano y se guarda
            sola en la carpeta de su idioma dentro de <strong className="text-slate-200">08_Idiomas</strong> del documental en la
            Mac al crearla: no se descarga nada ni hay que elegir carpeta; debajo de cada pieza dice dónde quedó.
            Las traducciones se piden en el chat de Gemini de este documental.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
          {batchRunning ? (
            <button type="button" onClick={() => void stopAll()} className={BTN_STOP} title="Para todo lo que se está creando; lo ya hecho se conserva">
              ⏹️ Detener todo
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={!status?.hasFolder || batchBusy}
                onClick={() => void runAll('all')}
                className={BTN_MAKE}
                title="Crea todas las piezas de todos los idiomas, una tras otra: subtítulos, título y descripción, miniatura y audio completo. Lo hace la Mac: puedes cerrar la página (salvo mientras prepara la música y los efectos del audio)."
              >
                ▶️ Crear todo ({hasGroups ? 'los idiomas de To Do' : 'todos los idiomas'})
              </button>
              <button
                type="button"
                disabled={!status?.hasFolder || batchBusy}
                onClick={() => void runAll('resume')}
                className={BTN_SOFT}
                title="Sigue donde se quedó: hace solo las piezas que faltan, fallaron o quedaron viejas, en todos los idiomas"
              >
                ⏯️ Retomar donde se quedó
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setOpen(allOpen ? {} : Object.fromEntries(shownRows.map((l) => [l.code, true])))}
            className={BTN_SOFT}
          >
            {allOpen ? '▴ Cerrar todos' : '▾ Abrir todos'}
          </button>
          <button type="button" onClick={() => void load()} className={BTN_SOFT}>
            🔄 Actualizar
          </button>
        </div>
      </div>

      {loadError && (
        <div className="px-3 py-2 rounded-xl text-xs font-semibold border bg-amber-950/70 border-amber-500/60 text-amber-200">⚠️ {loadError}</div>
      )}
      {status && !status.hasFolder && (
        <div className="px-3 py-2 rounded-xl text-xs font-semibold border bg-amber-950/70 border-amber-500/60 text-amber-200">
          ⚠️ Este documental no tiene su carpeta en la Mac; elígela primero en la Etapa 1.
        </div>
      )}
      {status && extensionQuiet && (
        <div className="px-3 py-2 rounded-xl text-[11px] border bg-slate-950/80 border-slate-800 text-slate-400 leading-snug">
          ℹ️ Las traducciones y las imágenes las hace Gemini Web en el Chrome de la Mac. Ahora mismo la extensión no da señales:
          abre Chrome en la Mac con Huellas Master antes de crear.
        </div>
      )}

      {(batchNotice || (stemPrep?.lang === '*' && stemPrep.label)) && (
        <div className="px-3 py-2 rounded-xl text-xs font-semibold border bg-sky-950/40 border-sky-500/30 text-sky-200 space-y-1">
          {batchNotice && <div>{batchNotice}</div>}
          {stemPrep?.lang === '*' && (
            <div className="flex items-center gap-2">
              <div className="w-3.5 h-3.5 rounded-full border-2 border-sky-300 border-t-transparent animate-spin shrink-0" />
              <span>
                {stemPrep.label} — no cierres esta página hasta que termine este paso (las voces lo esperan; lo demás ya se
                está creando).
              </span>
            </div>
          )}
        </div>
      )}
      {batch && (
        <div
          className={`rounded-xl p-3 text-[11px] border leading-snug space-y-1.5 ${
            batchRunning
              ? 'bg-sky-950/40 border-sky-500/30 text-sky-200'
              : batch.status === 'done'
                ? 'bg-emerald-950/30 border-emerald-500/30 text-emerald-200'
                : 'bg-amber-950/50 border-amber-500/40 text-amber-200'
          }`}
        >
          <div className="flex items-center gap-2 flex-wrap font-semibold">
            {batchRunning && <div className="w-3.5 h-3.5 rounded-full border-2 border-sky-300 border-t-transparent animate-spin shrink-0" />}
            <span>
              {batchRunning
                ? `${batch.mode === 'all' ? 'Creando todo' : 'Retomando'}: ${batch.done + batch.skipped} de ${batch.total} piezas`
                : batch.status === 'done'
                  ? `✓ ${batch.mode === 'all' ? '«Crear todo»' : '«Retomar»'} terminó ${whenLabel(batch.finishedAt)}: ${batch.done} de ${batch.total} piezas hechas`
                  : `⚠️ ${batch.mode === 'all' ? '«Crear todo»' : '«Retomar»'} se detuvo ${whenLabel(batch.finishedAt)} (${batch.done} de ${batch.total} piezas hechas)${batch.stopReason ? `: ${batch.stopReason}` : ''}. Pulsa «Retomar donde se quedó» para seguir desde ahí.`}
            </span>
          </div>
          {batchRunning && (
            <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-sky-400 transition-all"
                style={{ width: `${Math.round(((batch.done + batch.skipped) / Math.max(1, batch.total)) * 100)}%` }}
              />
            </div>
          )}
          {batch.steps
            .filter((s) => s.status === 'running')
            .map((s) => (
              <div key={`${s.lang}|${s.kind}`}>
                ⏳ {langName(s.lang)} · {KIND_LABEL[s.kind]}
                {rows.find((l) => l.code === s.lang)?.jobs?.[s.kind]?.step ? `: ${rows.find((l) => l.code === s.lang)!.jobs[s.kind]!.step}` : '…'}
              </div>
            ))}
          {batchRunning && batch.stem === 'waiting' && (
            <div>🎵 Las voces esperan a la música y los efectos sin voz, que prepara el editor de esta página.</div>
          )}
          {batch.stem === 'failed' && batch.stemMessage && (
            <div>🎵 Sin la música y los efectos sin voz ({batch.stemMessage}): las voces se graban y el audio completo se mezcla al retomar.</div>
          )}
          {batch.steps
            .filter((s) => s.status === 'error')
            .map((s) => (
              <div key={`${s.lang}|${s.kind}|e`} className="text-rose-200">
                ❌ {langName(s.lang)} · {KIND_LABEL[s.kind]}: {s.error}
              </div>
            ))}
          {!batchRunning &&
            batch.steps
              .filter((s) => s.status === 'skipped' || (s.status === 'done' && s.note && s.note !== 'Ya estaba hecho.'))
              .map((s) => (
                <div key={`${s.lang}|${s.kind}|n`} className="text-slate-300">
                  {s.status === 'skipped' ? '⏭️' : 'ℹ️'} {langName(s.lang)} · {KIND_LABEL[s.kind]}: {s.note}
                </div>
              ))}
        </div>
      )}

      {status && (
        <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3 space-y-1.5">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 min-w-0 flex-wrap">
              <span className="text-sm font-extrabold text-slate-100">{original.label}</span>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">{original.code}</span>
              <Chip tone="done">✓ El del documental</Chip>
              <span className="text-[11px] text-slate-400">Se crea en sus etapas (2, 3, 7 y 9); de él salen los demás idiomas.</span>
            </div>
            {(base || prepareBaseTiming) && !isPhone() && (
              <button
                type="button"
                onClick={() => void reveal(original.code, 'srt')}
                className={BTN_GET}
                title={`Guarda los subtítulos (y el título y la descripción) en ${original.prose} en 08_Idiomas/${original.name} (${original.code}), sin abrir ninguna ventana`}
              >
                💾 Guardar {original.prose} en su carpeta
              </button>
            )}
          </div>
          {notices[original.code] && (
            <div className="text-[11px] font-semibold text-emerald-300 break-all">{notices[original.code]}</div>
          )}
          <div className={`text-[11px] leading-snug ${base || prepareBaseTiming ? 'text-slate-400' : 'text-amber-300 font-semibold'}`}>
            {base ? (
              base.fromMontage ? (
                <>
                  ⏱️ Subtítulos y audio usan los tiempos del <strong className="text-sky-200">montaje actual del editor</strong>{' '}
                  (sin necesidad de exportar el video; se vuelven a tomar al crear cada pieza, último cambio{' '}
                  {whenLabel(base.mtimeMs)}): {base.cues} subtítulos, {base.sentences} frases, hasta el minuto {clock(base.endSec)}
                  {base.hookLines > 0 ? `, con las ${base.hookLines} líneas del gancho de apertura delante` : ''}.
                </>
              ) : (
                <>
                  ⏱️ Subtítulos y audio usan por ahora los tiempos de <strong className="text-sky-200">{base.fileName}</strong> (del
                  video exportado el {whenLabel(base.mtimeMs)}): {base.cues} subtítulos, {base.sentences} frases, hasta el minuto{' '}
                  {clock(base.endSec)}
                  {base.hookLines > 0 ? `, con las ${base.hookLines} líneas del gancho de apertura delante` : ''}. Al crear una pieza
                  se toman los del montaje actual del editor.
                </>
              )
            ) : prepareBaseTiming ? (
              <>
                ⏱️ Subtítulos y audio se harán con los tiempos del montaje actual del editor (con el gancho si está activado): se
                toman al pulsar «Crear .srt» o «Crear audio completo». No hace falta exportar el video.
              </>
            ) : (
              <>⚠️ Subtítulos y audio: {status.baseError}</>
            )}
          </div>
          {status.stemDiffersFromExport && (
            <div className="text-[11px] leading-snug text-amber-300 font-semibold">
              ⚠️ El audio en otros idiomas va con el montaje actual, que no es el del video exportado ({status.stemDiffersFromExport.replace(/\.$/, '')}).
              Si ese video ya está en YouTube, su audio en otros idiomas no coincidirá: exporta y sube el video de nuevo.
            </div>
          )}
          {status.spanishFiles && (status.spanishFiles.srt || status.spanishFiles.thumbnails.length > 0) && (
            <div className="text-[10px] text-slate-500 break-all leading-snug">
              📁 En la Mac, en sus carpetas de siempre:{' '}
              {[status.spanishFiles.srt, ...status.spanishFiles.thumbnails].filter(Boolean).join(' · ')}
            </div>
          )}
          {!seoReady && (
            <div className="text-[11px] leading-snug text-amber-300 font-semibold">
              ⚠️ Título y descripción: falta {status.seoSource?.title ? 'la descripción' : 'el título'} de YouTube en {original.prose}; créalo
              primero en la Etapa 9.
            </div>
          )}
          {(!status.thumbSource || (!status.officialThumb.horizontal && !status.officialThumb.vertical)) && (
            <div className="text-[11px] leading-snug text-amber-300 font-semibold">
              ⚠️ Miniatura: falta {!status.thumbSource ? 'el «Texto en Pantalla»' : 'la miniatura oficial'} en {original.prose}; créala primero
              en la Etapa 3.
            </div>
          )}
        </div>
      )}

      <div className="space-y-2">
        {!status && !loadError && <div className="text-xs text-slate-400">Leyendo el estado en la Mac…</div>}
        {hasGroups && (
          <div className="space-y-1.5">
            <div className="inline-flex rounded-xl border border-slate-700 overflow-hidden" role="tablist" aria-label="Grupo de idiomas">
              {(
                [
                  { id: 'todo', label: `📝 To Do · ${todoRows.length}`, title: 'Los idiomas que hacemos nosotros: YouTube no los dobla' },
                  { id: 'auto', label: `🤖 YouTube Auto · ${autoRows.length}`, title: 'Los idiomas que YouTube dobla y traduce solo' },
                ] as const
              ).map((g) => (
                <button
                  key={g.id}
                  type="button"
                  role="tab"
                  aria-selected={group === g.id}
                  title={g.title}
                  onClick={() => setGroup(g.id)}
                  className={`px-3 py-1.5 text-xs font-bold cursor-pointer ${
                    group === g.id ? 'bg-sky-600 text-white' : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
                  }`}
                >
                  {g.label}
                </button>
              ))}
            </div>
            <div className="text-[11px] text-slate-400 leading-snug max-w-3xl">
              {group === 'auto' ? (
                <>
                  Con el video subido en <strong className="text-slate-200">English (United States)</strong>, YouTube dobla el audio
                  y traduce los subtítulos, el título y la descripción de estos idiomas por su cuenta: no hace falta crear
                  nada y «Crear todo» no los incluye. Cada pieza se puede seguir creando a mano (la pista en español es la
                  que usan los Viral Clips y tráileres en español).
                </>
              ) : (
                <>Estos idiomas no los hace YouTube: los creamos aquí y se suben a mano. «Crear todo» y «Retomar» trabajan solo con ellos.</>
              )}
            </div>
          </div>
        )}
        {shownRows.map((lang) => {
          const has = (k: LangKind) => lang.kinds.includes(k);
          const isOpen = Boolean(open[lang.code]);
          const fmt = THUMB_FORMATS.find((f) => f.o === (rowFormat[lang.code] || 'horizontal')) || THUMB_FORMATS[0];
          const thumbFile = lang.thumbnail[fmt.o];
          const anyThumb = lang.thumbnail.horizontal || lang.thumbnail.vertical;
          const jobs = lang.jobs || {};
          const preparingStem = stemPrep?.lang === lang.code;
          const thumbDraft = thumbDrafts[lang.code];
          const thumbValue = typeof thumbDraft === 'string' ? thumbDraft : lang.thumbText;
          const seoDraft = seoDrafts[lang.code] || {};
          const seoTitle = typeof seoDraft.title === 'string' ? seoDraft.title : lang.seo?.title || '';
          const seoDescription = typeof seoDraft.description === 'string' ? seoDraft.description : lang.seo?.description || '';
          const summary: Array<{ k: LangKind; label: string; done: boolean; warn: boolean }> = [
            { k: 'seo', label: 'Título y descripción', done: Boolean(lang.seo), warn: Boolean(lang.seo?.stale) },
            { k: 'thumbnail', label: 'Miniatura', done: Boolean(anyThumb), warn: false },
            { k: 'srt', label: 'Subtítulos', done: Boolean(lang.srt), warn: Boolean(lang.srt?.stale) },
            { k: 'voice', label: 'Audio', done: Boolean(lang.mix), warn: Boolean(lang.voice && (!lang.mix || lang.voice.stale)) },
          ];
          return (
            <div key={lang.code} className="bg-slate-900/60 border border-slate-800 rounded-xl overflow-hidden">
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => setOpen((o) => ({ ...o, [lang.code]: !o[lang.code] }))}
                className="w-full px-3 py-2.5 flex items-center justify-between gap-3 flex-wrap text-left cursor-pointer hover:bg-slate-900"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span className="text-slate-400 text-xs w-3">{isOpen ? '▾' : '▸'}</span>
                  <span className="text-sm font-extrabold text-slate-100">
                    {YOUTUBE_LANG_NAME[lang.code] || lang.youtubeName || lang.name}
                  </span>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">{lang.code}</span>
                </span>
                <span className="flex items-center gap-1.5 flex-wrap">
                  {summary
                    // New documentaries: a per-language thumbnail only shows once one was made by hand
                    .filter((p) => has(p.k) && (p.k !== 'thumbnail' || autoThumbnails || p.done))
                    .map((p) => (
                      <Chip key={p.k} tone={isRunning(jobs[p.k]) ? 'busy' : p.warn ? 'warn' : p.done ? 'done' : 'todo'}>
                        {isRunning(jobs[p.k]) ? '⏳' : p.warn ? '⚠️' : p.done ? '✓' : '·'} {p.label}
                      </Chip>
                    ))}
                </span>
              </button>
              {lang.sloganWarning && (
                <div className="mx-3 mb-2.5 px-3 py-2 rounded-xl text-[11px] leading-snug font-semibold border bg-amber-950/70 border-amber-500/60 text-amber-200">
                  ⚠️ {lang.sloganWarning}
                </div>
              )}

              {isOpen && (
                <div className="px-3 pb-3 space-y-2">
                  {notices[lang.code] && (
                    <div className="px-3 py-2 rounded-xl text-xs font-semibold border bg-amber-950/70 border-amber-500/60 text-amber-200">
                      {notices[lang.code]}
                    </div>
                  )}

                  {has('seo') && (
                    <Piece
                      title="📝 Título y descripción"
                      state={
                        lang.seo ? (
                          <>
                            <Chip tone="done">
                              ✓ {lang.seo.edited ? 'Corregido' : 'Traducido'} {whenLabel(lang.seo.at)}
                            </Chip>
                            {lang.seo.stale && (
                              <span className="text-[11px] text-amber-300 font-semibold">
                                ⚠️ el título o la descripción en español cambiaron después: vuelve a traducir
                              </span>
                            )}
                          </>
                        ) : (
                          <Chip tone="todo">Sin traducir</Chip>
                        )
                      }
                    >
                      <div className="flex items-center gap-2 flex-wrap">
                        {isRunning(jobs.seo) ? (
                          <button type="button" onClick={() => void cancel(lang, 'seo')} className={BTN_STOP}>
                            ⏹️ Cancelar
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={!seoReady || Boolean(busy[`${lang.code}|seo`])}
                            onClick={() => void start(lang, 'seo')}
                            className={BTN_MAKE}
                            title={seoReady ? undefined : 'Falta el título o la descripción de YouTube en español (Etapa 9)'}
                          >
                            {lang.seo ? '🔁 Volver a traducir' : '✨ Traducir título y descripción'}
                          </button>
                        )}
                      </div>
                      {lang.seo && (
                        <div className="space-y-2">
                          <div>
                            <div className="flex items-center justify-between gap-2 mb-0.5">
                              <label className="text-[10px] text-slate-400">
                                Título ({seoTitle.length}/{TITLE_MAX}
                                {seoTitle.length > TITLE_MAX ? ' — YouTube lo corta' : ''})
                              </label>
                              <button type="button" onClick={() => void copy(`${lang.code}|t`, seoTitle)} className={BTN_SOFT}>
                                {copied === `${lang.code}|t` ? '✓ Copiado' : '📋 Copiar título'}
                              </button>
                            </div>
                            <textarea
                              rows={2}
                              dir={lang.rtl ? 'rtl' : 'ltr'}
                              value={seoTitle}
                              onChange={(e) => setSeoDrafts((d) => ({ ...d, [lang.code]: { ...d[lang.code], title: e.target.value } }))}
                              onBlur={() => void saveSeoText(lang)}
                              className={`w-full bg-slate-950 border rounded-lg px-3 py-2 text-xs font-bold outline-none resize-y leading-snug ${
                                seoTitle.length > TITLE_MAX ? 'border-amber-500 text-amber-200' : 'border-slate-700 focus:border-sky-400 text-slate-100'
                              }`}
                            />
                          </div>
                          <div>
                            <div className="flex items-center justify-between gap-2 mb-0.5">
                              <label className="text-[10px] text-slate-400">Descripción ({seoDescription.length} caracteres)</label>
                              <button type="button" onClick={() => void copy(`${lang.code}|d`, seoDescription)} className={BTN_SOFT}>
                                {copied === `${lang.code}|d` ? '✓ Copiado' : '📋 Copiar descripción'}
                              </button>
                            </div>
                            <textarea
                              rows={8}
                              dir={lang.rtl ? 'rtl' : 'ltr'}
                              value={seoDescription}
                              onChange={(e) => setSeoDrafts((d) => ({ ...d, [lang.code]: { ...d[lang.code], description: e.target.value } }))}
                              onBlur={() => void saveSeoText(lang)}
                              className="w-full bg-slate-950 border border-slate-700 focus:border-sky-400 rounded-lg px-3 py-2 text-xs text-slate-200 outline-none resize-y leading-relaxed"
                            />
                          </div>
                        </div>
                      )}
                      <JobBox job={jobs.seo} />
                      {lang.seo && lang.folder && (
                        <div className="text-[10px] text-slate-500 break-all">
                          📁 En la Mac: {lang.folder}/{lang.seo.fileName}
                        </div>
                      )}
                    </Piece>
                  )}

                  {has('thumbnail') && (
                    <Piece
                      title="🖼️ Miniatura"
                      state={
                        thumbFile ? (
                          <Chip tone="done">
                            ✓ {fmt.label} creada {whenLabel(thumbFile.mtimeMs)}
                          </Chip>
                        ) : (
                          <Chip tone="todo">{fmt.label} sin crear</Chip>
                        )
                      }
                    >
                      <div className="flex items-center gap-2 flex-wrap">
                        <div
                          className="flex items-center rounded-lg overflow-hidden border border-slate-700"
                          role="group"
                          aria-label={`Formato de la miniatura en ${lang.name}`}
                        >
                          {THUMB_FORMATS.map((f) => (
                            <button
                              key={f.o}
                              type="button"
                              disabled={isRunning(jobs.thumbnail)}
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
                        {isRunning(jobs.thumbnail) ? (
                          <button type="button" onClick={() => void cancel(lang, 'thumbnail')} className={BTN_STOP}>
                            ⏹️ Cancelar
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={
                              !status?.hasFolder || !status.thumbSource || !status.officialThumb[fmt.o] || Boolean(busy[`${lang.code}|thumbnail`])
                            }
                            onClick={() => void start(lang, 'thumbnail', fmt.o)}
                            className={BTN_MAKE}
                            title={
                              status?.officialThumb[fmt.o]
                                ? `Gemini toma la miniatura oficial ${fmt.name} (${fmt.label}) en español y le cambia solo el texto; después se le ponen el logo y el sello`
                                : `Falta la miniatura oficial ${fmt.name} (${fmt.label}) en español: créala primero en la Etapa 3`
                            }
                          >
                            {thumbFile ? '🔁 Volver a crear la miniatura' : '🖼️ Crear miniatura'} {fmt.label}
                          </button>
                        )}
                      </div>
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
                        {thumbFile && (
                          <a
                            href={langFileUrl(docId, lang.code, 'thumbnail', { orientation: fmt.o, stamp: thumbFile.mtimeMs })}
                            target="_blank"
                            rel="noreferrer"
                            className="shrink-0"
                            title={`Abrir la miniatura ${fmt.label} a tamaño completo`}
                          >
                            <img
                              src={langFileUrl(docId, lang.code, 'thumbnail', { orientation: fmt.o, preview: true, stamp: thumbFile.mtimeMs })}
                              alt={`Miniatura ${fmt.label} en ${lang.name}`}
                              className={`${fmt.o === 'vertical' ? 'h-40' : 'h-24'} rounded-lg border border-slate-700 object-contain bg-black`}
                            />
                          </a>
                        )}
                      </div>
                      <JobBox job={jobs.thumbnail} />
                      {thumbFile && lang.folder && (
                        <div className="text-[10px] text-slate-500 break-all">
                          📁 En la Mac: {lang.folder}/{thumbFile.name}
                        </div>
                      )}
                    </Piece>
                  )}

                  {has('srt') && (
                    <Piece
                      title="💬 Subtítulos .srt"
                      state={
                        lang.srt ? (
                          <>
                            <Chip tone="done">✓ Creado {whenLabel(lang.srt.mtimeMs)}</Chip>
                            <span className="text-[11px] text-slate-400">{lang.srt.cues} subtítulos</span>
                            {lang.srt.stale && (
                              <span className="text-[11px] text-amber-300 font-semibold">⚠️ el video se exportó de nuevo después: vuelve a crearlo</span>
                            )}
                          </>
                        ) : (
                          <Chip tone="todo">Sin crear</Chip>
                        )
                      }
                    >
                      <div className="flex items-center gap-2 flex-wrap">
                        {isRunning(jobs.srt) ? (
                          <button type="button" onClick={() => void cancel(lang, 'srt')} className={BTN_STOP}>
                            ⏹️ Cancelar
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={!status?.hasFolder || (!base && !prepareBaseTiming) || Boolean(busy[`${lang.code}|srt`])}
                            onClick={() => void start(lang, 'srt')}
                            className={BTN_MAKE}
                            title="Los mismos subtítulos y tiempos que el español del montaje actual (con el gancho si está activado), traducidos"
                          >
                            {lang.srt ? '🔁 Volver a crear el .srt' : '✨ Crear .srt'}
                          </button>
                        )}
                      </div>
                      <JobBox job={jobs.srt} />
                      {lang.srt && lang.folder && (
                        <div className="text-[10px] text-slate-500 break-all">
                          📁 En la Mac: {lang.folder}/{lang.srt.name}
                        </div>
                      )}
                    </Piece>
                  )}

                  {has('voice') && (
                    <Piece
                      title="🎧 Audio completo"
                      state={
                        lang.voice && !lang.mix ? (
                          <Chip tone="warn">Solo la voz · falta la mezcla</Chip>
                        ) : lang.mix ? (
                          <>
                            <Chip tone="done">✓ Creado {whenLabel(lang.mix.mtimeMs)}</Chip>
                            {lang.voice && (
                              <span className="text-[11px] text-slate-400">
                                {clock(lang.voice.durationSec)}
                                {lang.voice.videoDurationSec > 0 ? ' (lo que dura el video)' : ''}
                                {lang.voice.spedUp > 0 ? ` · ${lang.voice.spedUp} tramo(s) algo más rápidos para caber` : ''}
                                {lang.voice.maxLateSec > 0.4 ? ` · retraso máximo ${lang.voice.maxLateSec.toFixed(1)} s` : ''}
                              </span>
                            )}
                            {lang.voice?.stale && (
                              <span className="text-[11px] text-amber-300 font-semibold">⚠️ el video se exportó de nuevo después: vuelve a crearlo</span>
                            )}
                          </>
                        ) : (
                          <Chip tone="todo">Sin crear</Chip>
                        )
                      }
                    >
                      <div className="flex items-center gap-2 flex-wrap">
                        {isRunning(jobs.voice) ? (
                          <button type="button" onClick={() => void cancel(lang, 'voice')} className={BTN_STOP}>
                            ⏹️ Cancelar
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={!status?.hasFolder || (!base && !prepareBaseTiming) || Boolean(busy[`${lang.code}|voice`]) || Boolean(stemPrep)}
                            onClick={() => void start(lang, 'voice')}
                            className={BTN_MAKE}
                            title={
                              base
                                ? `Un solo paso con el montaje actual del editor: ${status?.baseStemProblem ? 'prepara su música y sus efectos sin voz (unos 8 minutos para un video de 20, una sola vez por montaje), ' : ''}graba las ${lang.voiceCallsLeft} grabación(es) de voz que faltan (cada una gasta una de la cuota diaria de voz; las ya hechas se reutilizan) y lo mezcla todo en el archivo para YouTube`
                                : 'Toma los tiempos del montaje actual del editor, prepara su música y sus efectos sin voz, graba la voz y lo mezcla todo (no hace falta exportar el video)'
                            }
                          >
                            {preparingStem
                              ? '⏳ Preparando música y efectos…'
                              : `${lang.mix ? '🔁 Volver a crear el audio completo' : '🎧 Crear audio completo'}${base && lang.voiceCallsLeft > 0 ? ` (${lang.voiceCallsLeft} grabaciones de voz)` : ''}`}
                          </button>
                        )}
                      </div>
                      {lang.voice && !isRunning(jobs.voice) && (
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
                      <JobBox job={jobs.voice} />
                      {preparingStem && (
                        <div className="px-3 py-2 rounded-lg text-[11px] border bg-sky-950/40 border-sky-500/30 text-sky-200 flex items-center gap-2">
                          <div className="w-3.5 h-3.5 rounded-full border-2 border-sky-300 border-t-transparent animate-spin shrink-0" />
                          <span className="font-semibold">{stemPrep?.label}</span>
                        </div>
                      )}
                      {(lang.mix || lang.voice) && lang.folder && (
                        <div className="text-[10px] text-slate-500 break-all">
                          📁 En la Mac: {lang.folder}/{(lang.mix || lang.voice)!.name}
                        </div>
                      )}
                    </Piece>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
