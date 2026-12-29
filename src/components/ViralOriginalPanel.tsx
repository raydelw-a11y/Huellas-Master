import React, { useEffect, useRef, useState } from 'react';
import type { MusicEngine } from '../types';
import { DEFAULT_MUSIC_ENGINE, musicEngineName } from '../utils/musicEngine';
import { requestTrailerSong, trailerSongStyles, trailerSongTitle } from '../utils/trailerSong';
import { isHuellasExtensionDetected } from '../utils/webStudioBridge';
import { OwnScenesRun, ShortChecks, sceneIcon, type OwnScenesState, type ShortChecksState } from './OwnScenesRun';
import { MusicEnginePicker } from './MusicEnginePicker';

/**
 * A viral clip told again with new material (12/28/2026): Gemini writes its script, its scenes and its song's order from
 * the clip's subject, title and hook. The networks turn down what repeats the documentary. The recipe is kept apart on
 * the Mac: the clip in the list, and its video, do not change.
 */
interface OriginalText {
  text: string;
  display?: string;
}
interface OriginalRecipe {
  title: string;
  hook: string;
  lines: Array<OriginalText & { clips: number[]; en?: OriginalText }>;
  shots: Array<{ n: number; image: string; motion: string; hasPeople: boolean }>;
  musicPrompt: string;
  socialCaption: string;
  hashtags: string;
  pinnedComment: string;
  textsEn?: { title?: string; socialCaption?: string; hashtags?: string; pinnedComment?: string };
}
interface OriginalInfo {
  recipe: OriginalRecipe | null;
  at: number;
  pieceHash?: string;
  error: string;
  errorAt: number;
  seconds: number;
  issues: Array<{ text: string; stops: boolean; must?: boolean }>;
  checks?: ShortChecksState | null;
  ownScenes: { folder: string; missing: Array<{ n: number; file: string }> } & OwnScenesState | null;
  song?: string;
  job?: { status: 'running' | 'done' | 'error'; step: string; pct: number; error?: string; startedAt?: number } | null;
  video?: { title: string; lang: 'es' | 'en'; durationSec: number; url: string; lightUrl: string; ofThisRecipe: boolean; savedInDocFolder: string } | null;
}

const WAIT_MS = 12 * 60 * 1000;

export function ViralOriginalPanel(props: {
  docId: string;
  clipId: string;
  title: string;
  hook: string;
  /** What the clip of the documentary says now */
  now: string;
  lang: 'es' | 'en';
  docTitle: string;
  /** How the viral clips are shown now (title, captions, notice, cover, design) and the clip's number */
  look: Record<string, unknown>;
  api: (path: string) => string;
  media: (path: string) => string;
  CopyButton: React.ComponentType<{ label: string; disabled?: boolean; getText: () => string }>;
  notify: (text: string) => void;
  onAskGemini: (prompt: string) => void;
}): React.ReactElement {
  const { docId, clipId, api, notify } = props;
  const [info, setInfo] = useState<OriginalInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [topic, setTopic] = useState('');
  const [busy, setBusy] = useState(false);
  const [waitingSince, setWaitingSince] = useState(0);
  const [songEngine, setSongEngine] = useState<MusicEngine>(DEFAULT_MUSIC_ENGINE);
  const [songNote, setSongNote] = useState('');
  const mountSeen = useRef('');
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = async (): Promise<OriginalInfo | null> => {
    try {
      const resp = await fetch(api(`/api/viral-clips/original?docId=${encodeURIComponent(docId)}&clipId=${encodeURIComponent(clipId)}`), { cache: 'no-store' });
      const data = resp.ok ? await resp.json() : null;
      if (!data?.ok || !alive.current) return null;
      setInfo(data);
      return data;
    } catch {
      return null;
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId, clipId]);
  useEffect(() => {
    if (!waitingSince) return;
    const timer = window.setInterval(async () => {
      const got = await load();
      if (!alive.current) return;
      if (got && got.recipe && got.at > waitingSince) {
        setWaitingSince(0);
        setOpen(true);
        notify('🎬 Gemini escribió la receta del viral con material nuevo. Revísala antes de hacer las escenas.');
      } else if (got && got.error && got.errorAt > waitingSince) {
        setWaitingSince(0);
        notify(`⚠️ ${got.error}`);
      } else if (Date.now() - waitingSince > WAIT_MS) {
        setWaitingSince(0);
        notify('⚠️ Pasaron 12 minutos sin la receta. Si llega más tarde, aparecerá aquí al volver a abrir el clip.');
      }
    }, 5000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingSince]);

  // While it is being mounted (or its light copy is being made) the Mac is asked how it goes
  const mounting = info?.job?.status === 'running';
  const lightPending = Boolean(info?.video && !info.video.lightUrl);
  useEffect(() => {
    if (!mounting && !lightPending) return;
    const timer = window.setInterval(() => void load(), mounting ? 3000 : 10000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounting, lightPending, docId, clipId]);
  useEffect(() => {
    const now = info?.job?.status || '';
    if (mountSeen.current === 'running' && now === 'done') notify('🎬 El viral con material nuevo ya está montado: míralo aquí antes de publicarlo.');
    if (mountSeen.current === 'running' && now === 'error') notify(`⚠️ ${info?.job?.error || 'No se pudo montar el viral.'}`);
    mountSeen.current = now;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info?.job?.status]);

  const recipe = info?.recipe || null;
  const post = async (pathname: string, body: Record<string, unknown>) => {
    const resp = await fetch(api(pathname), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ docId, clipId, ...body }) });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) throw String(data.error || 'La Mac no pudo hacerlo.');
    return data;
  };
  /** Mounts it: its song first when it has none (or another one is asked for), then the voice, the scenes and the finish. */
  const mount = async (newSong = false) => {
    if (busy || songNote || mounting || !recipe) return;
    setBusy(true);
    const w = window as any;
    let asking = false;
    try {
      const shownAt = info?.at;
      const fresh = (await load()) || info;
      if (fresh?.job?.status === 'running') return;
      // (all of it before the song, which costs credits)
      if (fresh?.at !== shownAt) throw 'La receta cambió desde que la abriste: mírala y vuelve a pulsar «Montar el viral».';
      if (props.lang === 'en' && fresh?.recipe?.lines.some((l) => !l.en?.text)) throw 'A esta receta le faltan frases en inglés: pide otra a Gemini o móntala en español.';
      const wrong = (fresh?.issues || []).filter((i) => i.stops);
      if (wrong.some((i) => i.must)) throw `${wrong.map((i) => i.text).join(' ')} Pide otra receta.`;
      const lacks = fresh?.ownScenes?.missing || [];
      if (lacks.length > 0) throw `Faltan ${lacks.length} escenas: van en ${fresh?.ownScenes?.folder || '07_Viral_Clips'}.`;
      if (wrong.length > 0 && !window.confirm(`Esta receta tiene avisos:\n\n${wrong.map((i) => `• ${i.text}`).join('\n')}\n\n¿Montarla de todos modos?`)) return;
      let songOrder: Record<string, unknown> | null = null;
      if (newSong || !fresh?.song) {
        const styles = trailerSongStyles({ musicPrompt: recipe.musicPrompt });
        const songTitle = trailerSongTitle(props.docTitle, 1).replace(/^Trailer/, 'Viral');
        if (!isHuellasExtensionDetected()) songOrder = { engine: songEngine, styles, songTitle };
        else {
          // (the songs of trailers, ganchos and virales come back the same way: one at a time)
          if (w.__HUELLAS_TRAILER_SONG_RELAY__ || w.__HUELLAS_HOOK_SONG_BUSY__ || w.__HUELLAS_SUNO_TRACK_BUSY__ || Number(w.__HUELLAS_TRAILER_SONG_SLOT__)) {
            throw 'Ahora se está creando otra canción. Cuando termine, vuelve a pulsar «Montar el viral».';
          }
          asking = true;
          w.__HUELLAS_TRAILER_SONG_RELAY__ = true;
          setSongNote(`Pidiendo la canción a ${musicEngineName(songEngine)}…`);
          const audioDataUrl = await requestTrailerSong(songEngine, styles, songTitle, setSongNote);
          setSongNote('Canción recibida; guardándola en la Mac…');
          await post('/api/viral-clips/original/music', { audioDataUrl, recipeAt: shownAt });
        }
      }
      let confirmedReasons = wrong.map((i) => i.text);
      let confirmedPieceHash = fresh?.pieceHash || '';
      if (asking && wrong.length > 0) {
        const latest = await load();
        if (latest?.pieceHash && latest.pieceHash !== confirmedPieceHash) {
          const latestWrong = (latest.issues || []).filter((i) => i.stops);
          const reconfirmLines = latestWrong.length > 0 ? latestWrong.map((i) => `• ${i.text}`).join('\n') : '• La pieza cambió tras añadir la canción.';
          if (
            !window.confirm(
              `La pieza cambió mientras se creaba la canción. Confirma de nuevo si quieres montarla con estos avisos:\n\n${reconfirmLines}\n\n¿Montarlo de todos modos?`
            )
          ) {
            return;
          }
          confirmedReasons = latestWrong.map((i) => i.text);
          confirmedPieceHash = latest.pieceHash;
        }
      }
      const data = await post('/api/viral-clips/original/render', {
        lang: props.lang,
        look: props.look,
        baseAt: shownAt,
        anyway: wrong.length > 0,
        ...(wrong.length > 0 ? { confirmedReasons, confirmedPieceHash } : {}),
        ...(songOrder ? { songOrder } : {}),
      });
      if (data.waitingSong) notify('🎵 Canción pedida a la Mac: cuando llegue, el viral se monta solo.');
      mountSeen.current = 'running';
      await load();
    } catch (why) {
      notify(`⚠️ ${typeof why === 'string' ? why.replace(/^\s*(⚠️|🛑)\s*/u, '') : 'No se pudo conectar con la Mac para montar el viral.'}`);
    } finally {
      if (asking) w.__HUELLAS_TRAILER_SONG_RELAY__ = false;
      setSongNote('');
      setBusy(false);
    }
  };
  const ask = async () => {
    if (busy || waitingSince) return;
    if (recipe && !window.confirm('Este clip ya tiene su receta. La de ahora se guarda aparte y se pide otra, con otras escenas. ¿Seguir?')) return;
    setBusy(true);
    try {
      const resp = await fetch(api('/api/viral-clips/original/order'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, clipId, title: props.title, hook: props.hook, topic, now: props.now }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok || !data.prompt) {
        notify(`⚠️ ${data.error || 'No se pudo preparar el pedido.'}`);
        return;
      }
      setWaitingSince(Date.now());
      props.onAskGemini(String(data.prompt));
      notify('🎬 Pedida a Gemini la receta del viral: guion, escenas y música nuevas. Aparecerá aquí.');
    } catch {
      notify('⚠️ No se pudo conectar con la Mac para pedir la receta.');
    } finally {
      setBusy(false);
    }
  };

  const missing = new Set((info?.ownScenes?.missing || []).map((m) => m.n));
  const shotsText = (only: (n: number) => boolean) =>
    (recipe?.shots || [])
      .filter((sh) => only(sh.n))
      .map((sh) => `Scene ${sh.n}${sh.hasPeople ? ' (people)' : ''}\nImage: ${sh.image}\nMotion: ${sh.motion}`)
      .join('\n\n');
  const textsOf = (lang: 'es' | 'en') =>
    lang === 'en' && recipe?.textsEn ? recipe.textsEn : { title: recipe?.title, socialCaption: recipe?.socialCaption, hashtags: recipe?.hashtags, pinnedComment: recipe?.pinnedComment };
  const texts = textsOf(props.lang);

  return (
    <div className="mt-2 rounded-xl border border-amber-500/30 bg-slate-950/50 px-2.5 py-2 space-y-1.5 text-xs" data-viral-original={clipId}>
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="font-bold text-amber-300">🆕 Versión con material nuevo</span>
        {recipe && (
          <button type="button" onClick={() => setOpen((v) => !v)} className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-200">
            {open ? 'Ocultar la receta' : 'Ver la receta'}
          </button>
        )}
      </div>
      <p className="text-[10px] text-slate-400">
        Gemini cuenta este mismo tema con otro guion, otras escenas y otra canción, para que las redes no lo tomen por repetido. El clip de la lista no cambia.
      </p>
      <div className="flex gap-1.5 flex-wrap">
        <input
          type="text"
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          placeholder="Tema o enfoque (opcional)"
          className="flex-1 min-w-[10rem] bg-slate-950 border border-slate-800 rounded-lg px-2 py-1 text-[11px] text-slate-200 outline-none"
        />
        <button
          type="button"
          onClick={() => void ask()}
          disabled={busy || Boolean(waitingSince)}
          className="px-2.5 py-1 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-200 font-bold disabled:opacity-50"
        >
          {waitingSince ? '⏳ Gemini la está escribiendo…' : recipe ? '✍️ Pedir otra receta' : '✍️ Pedir la receta'}
        </button>
        {Boolean(waitingSince) && (
          <button type="button" onClick={() => setWaitingSince(0)} className="text-[11px] text-slate-400 underline">
            Dejar de esperar
          </button>
        )}
      </div>
      {info?.error && !waitingSince && <p className="text-[11px] text-rose-300">⚠️ {info.error}</p>}
      {recipe && (
        <p className="text-[11px] text-slate-300">
          «{texts.title || recipe.title}» · unos {info?.seconds || 0} s · escenas {recipe.shots.length - missing.size} de {recipe.shots.length} listas
        </p>
      )}
      {recipe &&
        (info?.issues || []).map((i, k) => (
          <p key={k} className={`text-[11px] ${i.stops ? 'text-rose-200' : 'text-amber-200'}`}>
            {i.stops ? '⛔' : '⚠️'} {i.text}
          </p>
        ))}
      {recipe && (
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => void mount()}
            disabled={busy || Boolean(songNote) || mounting || Boolean(waitingSince) || missing.size > 0 || (info?.issues || []).some((i) => i.must)}
            className="px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-emerald-200 font-bold disabled:opacity-50"
          >
            {songNote || mounting ? '⏳ Montando…' : info?.video?.ofThisRecipe ? '🎬 Montar otra vez' : '🎬 Montar el viral'}
          </button>
          {mounting && (
            <button type="button" onClick={() =>
                void post('/api/viral-clips/original/stop', { startedAt: info?.job?.startedAt })
                  .catch((why) => notify(`⚠️ ${typeof why === 'string' ? why : 'No se pudo conectar con la Mac.'}`))
                  .then(load)
              } className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-200">
              Parar
            </button>
          )}
          {!mounting && !songNote && missing.size === 0 && (
            <>
              {info?.song && (
                <button
                  type="button"
                  onClick={() => {
                    if (window.confirm(`Se pedirá a ${musicEngineName(songEngine)} otra canción para este viral (gasta créditos). La de ahora se guarda aparte. ¿Seguir?`)) void mount(true);
                  }}
                  disabled={busy}
                  className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 disabled:opacity-50"
                >
                  🎵 Con otra canción
                </button>
              )}
              <MusicEnginePicker value={songEngine} onChange={setSongEngine} disabled={busy} />
            </>
          )}
        </div>
      )}
      {recipe && info?.checks && <ShortChecks target={{ docId, clipId }} state={info.checks} api={api} notify={notify} reload={load} />}
      {recipe && info?.ownScenes && (
        <OwnScenesRun target={{ docId, clipId }} recipeVersion={info?.at} scenes={recipe.shots.map((sh) => sh.n)} missing={[...missing]} state={info.ownScenes} api={api} notify={notify} reload={load} />
      )}
      {(songNote || mounting) && <p className="text-[11px] text-amber-200">{songNote || `${info?.job?.step || ''} · ${info?.job?.pct || 0}%`}</p>}
      {info?.job?.status === 'error' && !songNote && <p className="text-[11px] text-rose-300">⚠️ {info.job.error}</p>}
      {info?.video && (
        <div className="flex gap-3 flex-wrap items-start">
          <video
            key={info.video.lightUrl || info.video.url}
            controls
            playsInline
            preload="metadata"
            src={props.media(info.video.lightUrl || info.video.url)}
            className="w-40 rounded-xl border border-slate-800 bg-black"
            style={{ aspectRatio: '9 / 16' }}
          />
          <div className="space-y-1 max-w-xs">
            <p className="font-bold text-amber-200">{info.video.title}</p>
            <p className="text-[11px] text-slate-400">
              {info.video.lang === 'en' ? 'En inglés' : 'En español'} · {Math.round(info.video.durationSec)} s
            </p>
            {info.video.durationSec < 61 && <p className="text-[11px] text-rose-200">⚠️ No llega al minuto: TikTok no lo pagaría.</p>}
            {!info.video.ofThisRecipe && <p className="text-[11px] text-amber-200">⚠️ Este video es de la receta anterior.</p>}
            {info.video.savedInDocFolder ? (
              <p className="text-[10px] text-slate-500 break-words">Guardado en 07_Viral_Clips: {info.video.savedInDocFolder.split('/').pop()}</p>
            ) : (
              <p className="text-[11px] text-rose-200">⚠️ No se pudo copiar a 07_Viral_Clips.</p>
            )}
          </div>
        </div>
      )}
      {recipe && open && (
        <div className="space-y-2 border-t border-slate-800 pt-2">
          <div className="flex gap-1.5 flex-wrap">
            <props.CopyButton
              label={props.lang === 'en' ? 'Copiar el guion en inglés' : 'Copiar el guion'}
              disabled={props.lang === 'en' && recipe.lines.some((l) => !l.en?.text)}
              getText={() => recipe.lines.map((l) => (props.lang === 'en' ? l.en?.text || '' : l.text)).join('\n')}
            />
            <props.CopyButton label="Copiar las escenas que faltan" disabled={missing.size === 0} getText={() => shotsText((n) => missing.has(n))} />
            <props.CopyButton label="Copiar la canción" disabled={!recipe.musicPrompt} getText={() => recipe.musicPrompt} />
            <props.CopyButton label="Copiar la descripción" disabled={!texts.socialCaption} getText={() => [texts.socialCaption, texts.hashtags].filter(Boolean).join('\n\n')} />
            <props.CopyButton label="Copiar el comentario" disabled={!texts.pinnedComment} getText={() => String(texts.pinnedComment || '')} />
          </div>
          <p className="text-[10px] text-slate-400 break-words">
            Las escenas se guardan en <b className="text-slate-300">{info?.ownScenes?.folder || 'la carpeta del documental'}</b> con su número (Escena_01.mp4…).
          </p>
          {recipe.lines.map((l, i) => (
            <div key={i} className="border-l-2 border-amber-500/30 pl-2 space-y-0.5">
              <p className="text-slate-200">
                <b className="text-amber-300">{i + 1}.</b> {props.lang === 'en' && l.en?.text ? l.en.text : l.text}
              </p>
              {recipe.shots
                .filter((sh) => l.clips.includes(sh.n))
                .map((sh) => (
                  <p key={sh.n} className="text-[10px] text-slate-400">
                    {missing.has(sh.n) ? '⏳' : sceneIcon(info?.ownScenes?.reviews?.[sh.n])} {sh.n}
                    {sh.hasPeople ? ' 👤' : ''} · {sh.image}
                  </p>
                ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
