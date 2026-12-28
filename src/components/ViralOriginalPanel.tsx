import React, { useEffect, useRef, useState } from 'react';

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
  error: string;
  errorAt: number;
  seconds: number;
  issues: Array<{ text: string; stops: boolean }>;
  ownScenes: { folder: string; missing: Array<{ n: number; file: string }> } | null;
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
  api: (path: string) => string;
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

  const recipe = info?.recipe || null;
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
                    {missing.has(sh.n) ? '⏳' : '✅'} {sh.n}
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
