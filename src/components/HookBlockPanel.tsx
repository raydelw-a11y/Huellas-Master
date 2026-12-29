import { isOfficialIntroShown } from '../utils/brandClips';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isHuellasExtensionDetected, sendCommandToWebBridge } from '../utils/webStudioBridge';
import type { MusicEngine } from '../types';
import { DEFAULT_MUSIC_ENGINE, extensionSupportsSongVersions, flowMusicPrompt, musicEngineName, requestSongVersions } from '../utils/musicEngine';
import { MusicEnginePicker } from './MusicEnginePicker';
import { isLocalMediaRuntimeOrigin, subscribeMediaBridge } from '../utils/mediaBridge';
import { HOOK_DECKS, HookDecks, announceHookChange, HookWordsOverlay, hookApi, hookMedia, hookPieceIndexAt, hookSceneBlobUrl, hookServerOrigin, hookUsedClipsKey, loadHookSceneBlob, subscribeHookSceneBlobs, syncHookDecks } from './HookLivePlayer';
import {
  HOOK_MAX_SEC,
  HOOK_SFX_KINDS,
  HOOK_SFX_LABEL,
  formatHookClock,
  hookAudioSpan,
  hookCaptions,
  hookDurationSec,
  hookFrameSec,
  hookPieceMaxSec,
  hookVideoStarts,
  newHookId,
  normalizeHookBlock,
  suggestHookMusicSilences,
  type HookAudioPiece,
  type HookBlock,
  type HookMusicSilence,
  type HookRecipe,
  type HookSfxKind,
  type HookVideoPiece,
  type HookWordPiece,
  isHookBlockShown,
} from '../utils/hookBlock';
import { formatHookConceptBrief, type HookConcept, type HookConceptRecord } from '../utils/hookConcept';

// Gancho (Opción C del Intro Oficial): the short trailer that opens the documentary, in front of the Intro.
// This panel lives in the video editor: a bar that says what the gancho is, and a work screen with its player,
// its pieces on their lanes (picture, big words, voice, effects, music), the selected piece's settings and the
// script it is built from. The pieces are kept by the Mac (data/hook-blocks); the sound the player plays is the
// Mac's own mix, the same one the export carries.

/** Gemini orders that are not a stage travel under this number (the same channel as Viral Clips) */
const HOOK_GEMINI_STAGE = 970;
/** Track number of a song that is not one of the documentary's (the Etapa 8 queue ignores it) */
const HOOK_SONG_TRACK = 971;
const HOOK_SONG_LENGTH = '1:00';
const SCRIPT_WAIT_MS = 6 * 60 * 1000;

interface HookSceneInfo {
  clip: number;
  still: boolean;
  voice: string;
  image: string;
  url: string;
}
interface HookJob {
  kind: 'build' | 'render';
  status: 'running' | 'done' | 'error';
  step: string;
  pct: number;
  error?: string;
}
interface HookServerState {
  hook: HookBlock | null;
  durationSec: number;
  draft: { recipe?: HookRecipe; at?: number; source?: string; error?: string; errorAt?: number } | null;
  concept?: HookConceptRecord | null;
  job: HookJob | null;
  song: string;
  songPairId?: string;
  songVersions?: Array<{ version: number; file: string; active: boolean; url: string }>;
  preview: { url: string; lightUrl?: string; turnedUrl?: string; builtAt: number; hookUpdatedAt?: number; durationSec?: number; lufs?: number | null; provisionalMusic?: boolean } | null;
  /** Scenes of the gancho whose small copy for this player is ready on the Mac */
  proxies?: { ready: number; total: number };
  scenes?: HookSceneInfo[];
}

type Selection = { lane: 'video' | 'audio' | 'word'; id: string } | null;

const LANE_LABEL: Record<string, string> = {
  video: '🎬 Imagen',
  word: '🔠 Texto',
  voice: '🎙️ Voz',
  sfx: '💥 Efectos',
  music: '🎵 Música',
};
const ACT_LABEL: Record<number, string> = { 1: 'Inicio', 2: 'Recorrido', 3: 'Asombro' };

const btn = 'px-2 py-1 rounded-lg border text-[11px] font-bold cursor-pointer transition disabled:opacity-40 disabled:cursor-not-allowed';
const btnDark = `${btn} bg-slate-900 hover:bg-slate-800 border-slate-700 text-slate-200`;
const btnAmber = `${btn} bg-amber-500 hover:bg-amber-400 border-amber-300 text-slate-950`;
const btnRed = `${btn} bg-rose-600/25 hover:bg-rose-600/40 border-rose-500/50 text-rose-200`;
const field = 'w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-[12px] text-slate-100';

const r3 = (v: number) => Number(v.toFixed(3));
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const parseNums = (text: string): number[] =>
  String(text || '')
    .split(/[^0-9]+/)
    .map((x) => parseInt(x, 10))
    .filter((n) => Number.isFinite(n) && n > 0);

function NumField(props: { label: string; value: number; step?: number; min?: number; max?: number; suffix?: string; onChange: (v: number) => void }) {
  const [text, setText] = useState<string>(String(props.value));
  useEffect(() => setText(String(props.value)), [props.value]);
  const commit = (raw: string) => {
    const v = Number(String(raw).replace(',', '.'));
    if (!Number.isFinite(v)) return setText(String(props.value));
    props.onChange(clamp(v, props.min ?? -1e9, props.max ?? 1e9));
  };
  return (
    <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold">
      <span>
        {props.label}
        {props.suffix ? ` (${props.suffix})` : ''}
      </span>
      <input
        type="number"
        inputMode="decimal"
        step={props.step ?? 0.1}
        min={props.min}
        max={props.max}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        }}
        className={field}
      />
    </label>
  );
}

export function HookBlockPanel(props: {
  doc: any;
  /** 'inspector': a compact card for the editor's right panel; default: the full-width strip */
  layout?: 'bar' | 'inspector';
  notify: (text: string) => void;
  /** Whole seconds of the gancho kept on the Mac (0 while there is none): the documentary notes them for its chapters */
  onDuration?: (sec: number) => void;
  /** The work screen opened or closed (the editor stops its own playback under it) */
  onOpenChange?: (open: boolean) => void;
  /**
   * The documentary's subtitles as the editor draws them (null = the editor has them turned off): the gancho's
   * spoken lines are written the same way. `style` is what an export receives; `css` is the on-screen look,
   * in px of the editor's 520 px tall stage.
   */
  captions?: {
    style: Record<string, any>;
    textCase: string;
    maxChars: number;
    css: { fontFamily: string; fontPx: number; color: string; textShadow?: string; bgStyle: string; backgroundColor: string; boxShadow?: string; bottomPct: number };
  } | null;
}) {
  const { doc, notify } = props;
  const docId = String(doc?.id || '');
  const [open, setOpen] = useState<boolean>(false);
  const [tab, setTab] = useState<'pieces' | 'script'>('pieces');
  const [server, setServer] = useState<HookServerState | null>(null);
  const [macDown, setMacDown] = useState<boolean>(false);
  const [hook, setHook] = useState<HookBlock | null>(null);
  const [selection, setSelection] = useState<Selection>(null);
  const [saving, setSaving] = useState<boolean>(false);
  const [sound, setSound] = useState<{
    url: string;
    lufs: number | null;
    provisionalMusic: boolean;
    missingVoice: number;
    silenceReport?: Array<{
      id: string;
      fromSec: number;
      toSec: number;
      applied: boolean;
      alreadyQuiet: boolean;
      alreadyDropDb: number | null;
    }>;
  } | null>(null);
  // The editor's «🎣 Gancho» button (visible on the iPhone, where the inspector starts closed) opens it from outside
  const hasPiecesRef = useRef<boolean>(false);
  hasPiecesRef.current = Boolean(hook && hook.video.length > 0);
  useEffect(() => {
    const onOpen = () => {
      setOpen(true);
      if (!hasPiecesRef.current) setTab('script');
    };
    window.addEventListener('huellas:open-hook-block', onOpen);
    return () => window.removeEventListener('huellas:open-hook-block', onOpen);
  }, []);
  // Full screen, always horizontal. Where the browser allows it (Mac, Android) the real full screen with the
  // orientation locked to landscape; on the iPhone (no full screen for a page) the player fills the screen and
  // turns itself 90° while the phone is held upright.
  const [fullView, setFullView] = useState<boolean>(false);
  const [viewport, setViewport] = useState<{ w: number; h: number }>(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 720,
  }));
  useEffect(() => {
    if (!fullView) return;
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    const onFsChange = () => {
      if (!document.fullscreenElement && fullViewNativeRef.current) {
        fullViewNativeRef.current = false;
        setFullView(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullView(false);
    };
    onResize();
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    document.addEventListener('fullscreenchange', onFsChange);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
      document.removeEventListener('fullscreenchange', onFsChange);
      window.removeEventListener('keydown', onKey);
    };
  }, [fullView]);
  const fullViewNativeRef = useRef<boolean>(false);
  // iPhone: a page cannot cover Safari's/Chrome's bars; only a video's own player is truly full screen (and it
  // turns to landscape). There the button plays the montaged gancho video in that player.
  const fullVideoRef = useRef<HTMLVideoElement | null>(null);
  // While the phone plays the montaged video the scenes' download waits: both share the tunnel (~8 Mbps)
  const sceneLoadHoldRef = useRef<boolean>(false);
  // The phone plays the light copy (the montage itself is too heavy for the tunnel)
  const previewUrl = server?.preview?.lightUrl || server?.preview?.url || '';
  const lightUrlRef = useRef<string>('');
  const turnedUrlRef = useRef<string>('');
  lightUrlRef.current = previewUrl;
  turnedUrlRef.current = server?.preview?.turnedUrl || '';
  const fullVideoReport = (ev: string, v: HTMLVideoElement | null) => {
    try {
      void fetch(hookApi('/api/editor/voice-diagnostic'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tag: 'hook-full',
          ev,
          docId,
          light: Boolean(server?.preview?.lightUrl),
          turned: Boolean(v && turnedUrlRef.current && (v.getAttribute('src') || '') === hookMedia(turnedUrlRef.current)),
          upright: typeof window !== 'undefined' && window.innerHeight > window.innerWidth,
          ct: v ? Number(v.currentTime.toFixed(2)) : -1,
          dur: v && Number.isFinite(v.duration) ? Number(v.duration.toFixed(1)) : 0,
          rs: v?.readyState ?? -1,
          net: v?.networkState ?? -1,
          err: v?.error ? String(v.error.code) : '',
          ua: navigator.userAgent,
        }),
      }).catch(() => {});
    } catch {
      /* diagnostics only */
    }
  };
  useEffect(() => {
    // Leaving the iPhone's player stops the video (it would keep playing, hidden, under the editor)
    const v = fullVideoRef.current;
    if (!v) return;
    const stop = () => {
      v.pause();
      sceneLoadHoldRef.current = false;
    };
    // The phone turned while the sideways copy plays (its rotation lock is off, so the player turned too): the
    // upright copy takes over from the same moment
    const onTurn = () => {
      const anyV: any = v;
      if (!anyV.webkitDisplayingFullscreen || !turnedUrlRef.current || !lightUrlRef.current) return;
      const landscape = window.matchMedia?.('(orientation: landscape)').matches;
      const playingTurned = (v.getAttribute('src') || '') === hookMedia(turnedUrlRef.current);
      if (!landscape || !playingTurned) return;
      const at = v.currentTime;
      fullVideoReport('turned-swap', v);
      v.addEventListener(
        'canplay',
        () => {
          if (at > 0.5) {
            try {
              v.currentTime = at;
            } catch {
              /* plays from the start */
            }
          }
        },
        { once: true }
      );
      v.src = hookMedia(lightUrlRef.current);
      const started = v.play();
      if (started?.catch) started.catch(() => {});
    };
    v.addEventListener('webkitendfullscreen', stop);
    window.addEventListener('orientationchange', onTurn);
    return () => {
      v.removeEventListener('webkitendfullscreen', stop);
      window.removeEventListener('orientationchange', onTurn);
    };
  }, [previewUrl, open, tab]);
  const enterFullView = async () => {
    const pageFullScreen = Boolean((document.documentElement as any).requestFullscreen) && (document as any).fullscreenEnabled !== false;
    if (!pageFullScreen) {
      const v: any = fullVideoRef.current;
      if (v) {
        // Synchronous, inside the tap: on the iPhone a video without playsinline goes full screen when it plays.
        // Never a seek before it has data (it freezes the iPhone's player): it starts over only once loaded.
        // Held upright: the sideways copy, which fills the screen horizontally whatever the rotation lock says.
        // Held sideways already: the upright copy.
        const upright = window.innerHeight > window.innerWidth;
        const wanted = hookMedia(upright && turnedUrlRef.current ? turnedUrlRef.current : lightUrlRef.current);
        if (wanted && (v.getAttribute('src') || '') !== wanted) v.src = wanted;
        fullVideoReport('tap', v);
        sceneLoadHoldRef.current = true;
        if (v.readyState >= 2 && v.currentTime > 0.05) {
          try {
            v.currentTime = 0;
          } catch {
            /* stays where it was */
          }
        }
        const started = v.play?.();
        try {
          if (v.readyState >= 1) v.webkitEnterFullscreen?.();
        } catch {
          /* play() takes it to full screen anyway */
        }
        if (started?.catch)
          started.catch((e: any) => {
            sceneLoadHoldRef.current = false;
            fullVideoReport(`play-rejected:${String(e?.name || e)}`, v);
            notify('⚠️ El iPhone no pudo abrir el video del gancho. Comprueba que la Mac está encendida y vuelve a pulsar «⛶ Pantalla completa».');
          });
        return;
      }
      notify(
        'ℹ️ En el iPhone solo un video se ve a pantalla completa de verdad: pulsa «🎞️ Montar video del gancho» y, cuando termine, otra vez «⛶ Pantalla completa». Mientras, lo ves a pantalla llena dentro de la página.'
      );
    }
    setFullView(true);
    try {
      const root: any = document.documentElement;
      if (root.requestFullscreen && !document.fullscreenElement) {
        await root.requestFullscreen({ navigationUI: 'hide' });
        fullViewNativeRef.current = true;
      }
      await (screen.orientation as any)?.lock?.('landscape');
    } catch {
      // iPhone: no page full screen nor orientation lock; the player turns itself instead
    }
  };
  const exitFullView = () => {
    setFullView(false);
    try {
      (screen.orientation as any)?.unlock?.();
    } catch {
      /* nothing to unlock */
    }
    if (fullViewNativeRef.current && document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    fullViewNativeRef.current = false;
  };
  const [soundBusy, setSoundBusy] = useState<boolean>(false);
  const [soundError, setSoundError] = useState<string>('');
  const [playing, setPlaying] = useState<boolean>(false);
  const [clock, setClock] = useState<number>(0);
  const [recipe, setRecipe] = useState<HookRecipe | null>(null);
  const [recipeDirty, setRecipeDirty] = useState<boolean>(false);
  const [waitingScriptSince, setWaitingScriptSince] = useState<number>(0);
  const [concept, setConcept] = useState<HookConcept | null>(null);
  const [waitingConceptSince, setWaitingConceptSince] = useState<number>(0);
  const [copiedConcept, setCopiedConcept] = useState<boolean>(false);
  const [busy, setBusy] = useState<string>('');
  const [songNote, setSongNote] = useState<string>('');
  /** Who makes the gancho's song: Suno by default, Flow Music as backup */
  const [songEngine, setSongEngine] = useState<MusicEngine>(DEFAULT_MUSIC_ENGINE);
  const [songPromptText, setSongPromptText] = useState<string>('');
  const [silenceProposal, setSilenceProposal] = useState<Array<{ fromSec: number; toSec: number; reason: string }>>([]);
  const [scenePickerFor, setScenePickerFor] = useState<string>('');
  const [sceneFilter, setSceneFilter] = useState<string>('');

  const hookRef = useRef<HookBlock | null>(null);
  hookRef.current = hook;
  const undoRef = useRef<HookBlock[]>([]);
  const saveTimerRef = useRef<number | null>(null);
  const soundSeqRef = useRef<number>(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const deckRefs = useRef<Array<HTMLVideoElement | null>>(Array.from({ length: HOOK_DECKS }, () => null));
  const deckPieceRef = useRef<string[]>(Array.from({ length: HOOK_DECKS }, () => ''));
  /** When a deck's scene failed to load: it is given its scene again a moment later */
  const deckRetryAtRef = useRef<number[]>(Array.from({ length: HOOK_DECKS }, () => 0));
  // The gancho's scenes are downloaded once and kept in the page's memory (HookLivePlayer): this screen and the
  // editor's viewer play from the same copies
  const [scenesLoaded, setScenesLoaded] = useState<number>(0);
  const clockRef = useRef<number>(0);
  const playingRef = useRef<boolean>(false);
  const wallRef = useRef<{ at: number; from: number }>({ at: 0, from: 0 });
  const lanesRef = useRef<HTMLDivElement | null>(null);
  const [lanesWidth, setLanesWidth] = useState<number>(900);
  const lastJobStatusRef = useRef<string>('');

  const total = useMemo(() => hookDurationSec(hook), [hook]);
  const starts = useMemo(() => (hook ? hookVideoStarts(hook.video) : []), [hook]);
  const scenes = server?.scenes || [];
  const sceneByClip = useMemo(() => new Map(scenes.map((s) => [s.clip, s])), [scenes]);
  // The documentary notes how long its gancho is (its YouTube chapters run that much later)
  const roundedTotal = Math.round(total);
  const serverKnown = Boolean(server);
  const onDurationRef = useRef(props.onDuration);
  onDurationRef.current = props.onDuration;
  useEffect(() => {
    if (!serverKnown) return;
    const timer = window.setTimeout(() => onDurationRef.current?.(roundedTotal), 1500);
    return () => window.clearTimeout(timer);
  }, [roundedTotal, serverKnown, docId]);

  // ---------------------------------------------------------------------------------------------------
  // The Mac's copy
  // ---------------------------------------------------------------------------------------------------
  const load = useCallback(
    async (withScenes: boolean): Promise<HookServerState | null> => {
      if (!docId) return null;
      // Away from the Mac (GitHub Pages / iPhone) the page may not know the Mac's address yet (it is found a few seconds
      // after loading, and changes every time the Mac wakes up): that is not "the Mac is off", so wait for it
      if (!isLocalMediaRuntimeOrigin() && !hookServerOrigin()) return null;
      try {
        const resp = await fetch(hookApi(`/api/hook-block?docId=${encodeURIComponent(docId)}${withScenes ? '&scenes=1' : ''}`), { cache: 'no-store' });
        const data = await resp.json().catch(() => null);
        if (!resp.ok || !data?.ok) throw new Error(data?.error || 'sin respuesta');
        setMacDown(false);
        setServer((prev) => ({ ...(data as HookServerState), scenes: data.scenes || prev?.scenes }));
        return data as HookServerState;
      } catch {
        setMacDown(true);
        return null;
      }
    },
    [docId]
  );

  // First reading of the Mac's copy (the gancho itself and its recipe). Repeated until it succeeds: a single failed try
  // (address not known yet, a tunnel that just changed) used to leave "La Mac no responde" on for good.
  const firstLoadDoneRef = useRef<boolean>(false);
  const firstLoad = useCallback(async () => {
    const data = await load(false);
    if (!data || firstLoadDoneRef.current) return;
    firstLoadDoneRef.current = true;
    if (data.hook) setHook(normalizeHookBlock(data.hook));
    if (data.draft?.recipe || data.hook?.recipe) setRecipe((data.draft?.recipe || data.hook?.recipe) as HookRecipe);
    if (data.concept?.concept) setConcept(data.concept.concept);
  }, [load]);

  useEffect(() => {
    setServer(null);
    setHook(null);
    setRecipe(null);
    setRecipeDirty(false);
    setConcept(null);
    setWaitingConceptSince(0);
    setSelection(null);
    setSound(null);
    setMacDown(false);
    undoRef.current = [];
    firstLoadDoneRef.current = false;
    void firstLoad();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId]);

  // Not heard from the Mac yet (or it stopped answering): ask again every 10 s, and at once whenever the page learns a
  // new address for it
  const serverMissing = !server || macDown;
  useEffect(() => {
    if (!docId || !serverMissing) return;
    const retry = () => {
      if (firstLoadDoneRef.current) void load(false);
      else void firstLoad();
    };
    const timer = window.setInterval(retry, 10_000);
    const unsubscribe = subscribeMediaBridge(() => retry());
    return () => {
      window.clearInterval(timer);
      unsubscribe();
    };
  }, [docId, serverMissing, load, firstLoad]);

  useEffect(() => {
    if (open && docId && !server?.scenes) void load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, docId]);

  // While a job runs on the Mac, or a script is awaited from Gemini, the Mac is asked every few seconds
  const jobRunning = server?.job?.status === 'running';
  const proxiesReady = server?.proxies?.ready ?? 0;
  const proxiesTotal = server?.proxies?.total ?? 0;
  const proxiesPending = open && proxiesTotal > 0 && proxiesReady < proxiesTotal;
  useEffect(() => {
    if (!docId || (!jobRunning && !waitingScriptSince && !waitingConceptSince && !proxiesPending)) return;
    const timer = window.setInterval(() => void load(false), jobRunning || proxiesPending ? 2000 : 4000);
    return () => window.clearInterval(timer);
  }, [docId, jobRunning, waitingScriptSince, waitingConceptSince, proxiesPending, load]);

  // A finished job: its result is taken in
  useEffect(() => {
    const job = server?.job;
    const key = job ? `${job.kind}:${job.status}` : '';
    if (key === lastJobStatusRef.current) return;
    const was = lastJobStatusRef.current;
    lastJobStatusRef.current = key;
    if (!job || !was.endsWith(':running')) return;
    if (job.status === 'error') {
      notify(`⚠️ Gancho: ${job.error || 'no se pudo terminar.'}`);
    } else if (job.status === 'done' && job.kind === 'build' && server?.hook) {
      undoRef.current = [];
      setHook(normalizeHookBlock(server.hook));
      announceHookChange(docId, normalizeHookBlock(server.hook));
      setSelection(null);
      setTab('pieces');
      notify('✅ Gancho montado. Revísalo en «Piezas».');
    } else if (job.status === 'done' && job.kind === 'render') {
      notify('✅ Video del gancho listo.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server?.job?.status, server?.job?.kind]);

  // The script Gemini wrote arrives as the documentary's draft
  useEffect(() => {
    if (!waitingScriptSince) return;
    const draft = server?.draft;
    if (draft?.recipe && Number(draft.at) > waitingScriptSince) {
      setRecipe(draft.recipe);
      setRecipeDirty(false);
      setWaitingScriptSince(0);
      notify('✅ Gemini escribió el guion del gancho. Revísalo y pulsa «Crear las piezas».');
    } else if (draft?.error && Number(draft.errorAt) > waitingScriptSince) {
      setWaitingScriptSince(0);
      notify(`⚠️ El guion del gancho no se pudo leer: ${draft.error}`);
    } else if (Date.now() - waitingScriptSince > SCRIPT_WAIT_MS) {
      setWaitingScriptSince(0);
      notify('⚠️ Gemini no respondió con el guion del gancho. Vuelve a pedirlo.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server?.draft?.at, server?.draft?.errorAt, waitingScriptSince, server]);

  // The bespoke concept Gemini proposed arrives in concepto.json
  useEffect(() => {
    if (!waitingConceptSince) return;
    const rec = server?.concept;
    if (rec?.concept && Number(rec.at) > waitingConceptSince) {
      setConcept(rec.concept);
      setWaitingConceptSince(0);
      notify(`🎨 Gemini propuso el concepto único «${rec.concept.title}». Revísalo y cópialo cuando quieras diseñarlo a medida.`);
    } else if (rec?.error && Number(rec.errorAt) > waitingConceptSince) {
      setWaitingConceptSince(0);
      notify(`⚠️ El concepto del gancho no se pudo leer: ${rec.error}`);
    } else if (Date.now() - waitingConceptSince > SCRIPT_WAIT_MS) {
      setWaitingConceptSince(0);
      notify('⚠️ Gemini no respondió con el concepto del gancho. Vuelve a pedirlo.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server?.concept?.at, server?.concept?.errorAt, waitingConceptSince, server]);

  // ---------------------------------------------------------------------------------------------------
  // Sound: the Mac mixes it; the player plays that file
  // ---------------------------------------------------------------------------------------------------
  const refreshSound = useCallback(async () => {
    if (!docId) return;
    const seq = ++soundSeqRef.current;
    setSoundBusy(true);
    setSoundError('');
    try {
      const resp = await fetch(hookApi('/api/hook-block/sound'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId }),
      });
      const data = await resp.json().catch(() => null);
      if (seq !== soundSeqRef.current) return;
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'La Mac no pudo mezclar el sonido.');
      setSound({
        url: String(data.url),
        lufs: data.lufs ?? null,
        provisionalMusic: Boolean(data.provisionalMusic),
        missingVoice: Number(data.missingVoice) || 0,
        silenceReport: Array.isArray(data.silenceReport) ? data.silenceReport : [],
      });
    } catch (e: any) {
      if (seq === soundSeqRef.current) setSoundError(String(e?.message || e));
    } finally {
      if (seq === soundSeqRef.current) setSoundBusy(false);
    }
  }, [docId]);

  useEffect(() => {
    if (open && hook && hook.video.length > 0 && !sound && !soundBusy) void refreshSound();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, Boolean(hook)]);

  // ---------------------------------------------------------------------------------------------------
  // Changing the pieces (kept on the Mac a moment after each change)
  // ---------------------------------------------------------------------------------------------------
  const scheduleSave = useCallback(() => {
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(async () => {
      saveTimerRef.current = null;
      const current = hookRef.current;
      if (!current || !docId) return;
      setSaving(true);
      try {
        const resp = await fetch(hookApi('/api/hook-block/save'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ docId, hook: { ...current, editedByHand: true } }),
        });
        const data = await resp.json().catch(() => null);
        if (!resp.ok || !data?.ok) throw new Error(data?.error || 'sin respuesta');
        // The editor's viewer and timeline take the change at once
        announceHookChange(docId, data.hook ? normalizeHookBlock(data.hook) : current);
        void refreshSound();
      } catch (e: any) {
        notify(`⚠️ El gancho no se guardó en la Mac: ${String(e?.message || e)}`);
      } finally {
        setSaving(false);
      }
    }, 600);
  }, [docId, notify, refreshSound]);

  const change = useCallback(
    (fn: (draft: HookBlock) => void) => {
      const prev = hookRef.current;
      if (!prev) return;
      const draft: HookBlock = JSON.parse(JSON.stringify(prev));
      fn(draft);
      const next = normalizeHookBlock({ ...draft, editedByHand: true, updatedAt: Date.now() });
      if (hookDurationSec(next) > HOOK_MAX_SEC) {
        notify(`⚠️ El gancho no puede pasar de ${HOOK_MAX_SEC} segundos.`);
        return;
      }
      undoRef.current = [...undoRef.current.slice(-29), prev];
      setHook(next);
      scheduleSave();
    },
    [notify, scheduleSave]
  );
  const undo = () => {
    const prev = undoRef.current.pop();
    if (!prev) return;
    setHook(prev);
    scheduleSave();
  };

  /** Moves every sound and word that starts at or after `fromSec` by `delta` (keeps them on their picture). */
  const ripple = (draft: HookBlock, fromSec: number, delta: number) => {
    if (Math.abs(delta) < 0.0005) return;
    for (const a of draft.audio) {
      if (a.kind === 'music') {
        if (a.startSec >= fromSec - 0.001) a.startSec = Math.max(0, a.startSec + delta);
        else if (a.startSec + (a.durSec || 0) >= fromSec - 0.001) a.durSec = Math.max(0.5, (a.durSec || 0) + delta);
      } else if (a.startSec >= fromSec - 0.001) a.startSec = Math.max(0, a.startSec + delta);
    }
    for (const w of draft.words) if (w.startSec >= fromSec - 0.001) w.startSec = Math.max(0, w.startSec + delta);
  };

  const selectedVideo = selection?.lane === 'video' ? hook?.video.find((p) => p.id === selection.id) || null : null;
  const selectedAudio = selection?.lane === 'audio' ? hook?.audio.find((p) => p.id === selection.id) || null : null;
  const selectedWord = selection?.lane === 'word' ? hook?.words.find((p) => p.id === selection.id) || null : null;

  const setVideoDuration = (id: string, durSec: number) =>
    change((d) => {
      const i = d.video.findIndex((p) => p.id === id);
      if (i < 0) return;
      const next = hookFrameSec(clamp(durSec, 0.1, hookPieceMaxSec(d.video[i])));
      const end = hookVideoStarts(d.video)[i] + d.video[i].durSec;
      ripple(d, end, next - d.video[i].durSec);
      d.video[i].durSec = next;
    });
  const removeVideo = (id: string) =>
    change((d) => {
      const i = d.video.findIndex((p) => p.id === id);
      if (i < 0) return;
      const start = hookVideoStarts(d.video)[i];
      const dur = d.video[i].durSec;
      // What sounded inside the piece goes with it only if it is an effect on its cut; the rest moves up
      ripple(d, start + dur, -dur);
      d.video.splice(i, 1);
    });
  const insertVideoAfter = (id: string, piece: HookVideoPiece) =>
    change((d) => {
      const i = d.video.findIndex((p) => p.id === id);
      const at = i < 0 ? d.video.length : i + 1;
      const startOfNew = i < 0 ? hookDurationSec(d) : hookVideoStarts(d.video)[i] + d.video[i].durSec;
      ripple(d, startOfNew, piece.durSec);
      d.video.splice(at, 0, piece);
    });
  const moveVideo = (id: string, dir: -1 | 1) =>
    change((d) => {
      const i = d.video.findIndex((p) => p.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= d.video.length) return;
      const tmp = d.video[i];
      d.video[i] = d.video[j];
      d.video[j] = tmp;
    });

  // ---------------------------------------------------------------------------------------------------
  // Player: the Mac's mix is the clock; three video decks take turns (the one showing and the next two, ready)
  // ---------------------------------------------------------------------------------------------------
  const pieceIndexAt = (t: number): number => hookPieceIndexAt(hookRef.current, t);

  const syncDecks = useCallback(
    (t: number, isPlaying: boolean) =>
      syncHookDecks({
        hook: hookRef.current,
        t,
        playing: isPlaying,
        decks: deckRefs.current,
        deckPiece: deckPieceRef.current,
        deckRetryAt: deckRetryAtRef.current,
        srcOf: (clip) => hookSceneBlobUrl(docId, clip),
      }),
    [docId]
  );
  const sceneByClipRef = useRef(sceneByClip);
  sceneByClipRef.current = sceneByClip;

  const readClock = (): number => {
    const a = audioRef.current;
    if (a && a.src && !a.paused && a.readyState >= 2) return a.currentTime;
    if (playingRef.current) return wallRef.current.from + (performance.now() - wallRef.current.at) / 1000;
    return clockRef.current;
  };

  const seek = useCallback(
    (t: number) => {
      const max = hookDurationSec(hookRef.current);
      const next = clamp(t, 0, Math.max(0, max - 0.01));
      clockRef.current = next;
      wallRef.current = { at: performance.now(), from: next };
      const a = audioRef.current;
      if (a && a.src) {
        try {
          a.currentTime = next;
        } catch {}
      }
      setClock(next);
      syncDecks(next, playingRef.current);
    },
    [syncDecks]
  );

  const pause = useCallback(() => {
    playingRef.current = false;
    setPlaying(false);
    audioRef.current?.pause();
    for (const el of deckRefs.current) if (el && !el.paused) el.pause();
  }, []);

  const play = useCallback(() => {
    const max = hookDurationSec(hookRef.current);
    if (!(max > 0)) return;
    if (clockRef.current >= max - 0.05) seek(0);
    wallRef.current = { at: performance.now(), from: clockRef.current };
    playingRef.current = true;
    setPlaying(true);
    const a = audioRef.current;
    if (a && a.src) {
      try {
        a.currentTime = clockRef.current;
      } catch {}
      void a.play().catch(() => {});
    }
  }, [seek]);

  useEffect(() => {
    if (!open) return;
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      if (!playingRef.current) return;
      const max = hookDurationSec(hookRef.current);
      const t = readClock();
      if (t >= max - 0.02) {
        clockRef.current = max;
        setClock(max);
        pause();
        return;
      }
      clockRef.current = t;
      setClock(t);
      syncDecks(t, true);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pause, syncDecks]);

  // The picture follows the pieces when they change or the screen opens
  useEffect(() => {
    if (!open) return;
    deckPieceRef.current = Array.from({ length: HOOK_DECKS }, () => '');
    deckRetryAtRef.current = Array.from({ length: HOOK_DECKS }, () => 0);
    syncDecks(clockRef.current, playingRef.current);
  }, [open, tab, hook, scenesLoaded, syncDecks]);

  // A new mix: the player keeps its place
  useEffect(() => {
    const a = audioRef.current;
    if (!a || !sound?.url) return;
    const src = hookMedia(sound.url);
    if (a.getAttribute('data-src') === src) return;
    const wasPlaying = playingRef.current;
    a.setAttribute('data-src', src);
    a.src = src;
    a.load();
    const onReady = () => {
      try {
        a.currentTime = clockRef.current;
      } catch {}
      if (wasPlaying && playingRef.current) void a.play().catch(() => {});
    };
    a.addEventListener('loadedmetadata', onReady, { once: true });
  }, [sound?.url]);

  useEffect(() => {
    if (!open) pause();
  }, [open, pause]);

  const onOpenChangeRef = useRef(props.onOpenChange);
  onOpenChangeRef.current = props.onOpenChange;
  useEffect(() => {
    onOpenChangeRef.current?.(open);
  }, [open]);

  // While the work screen is open the space bar plays and pauses the gancho (the editor leaves the keyboard alone)
  const playRef = useRef(play);
  playRef.current = play;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code !== 'Space' && e.key !== ' ') return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName || '';
      if (tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'INPUT' || tag === 'BUTTON' || tag === 'A' || target?.isContentEditable) return;
      if (tabRef.current !== 'pieces') return;
      e.preventDefault();
      if (playingRef.current) pause();
      else playRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, pause]);

  // The scenes the gancho uses are downloaded one after another and kept in memory while the screen is open
  const usedClipsKey = hookUsedClipsKey(hook);
  useEffect(() => {
    if (!open || !usedClipsKey || scenes.length === 0) return;
    let stopped = false;
    const wanted = usedClipsKey.split(',').map((n) => Number(n));
    void (async () => {
      for (let round = 0; round < 60 && !stopped; round++) {
        let missing = 0;
        for (const clip of wanted) {
          if (stopped) return;
          if (hookSceneBlobUrl(docId, clip)) continue;
          const scene = sceneByClipRef.current.get(clip);
          if (!scene) continue;
          while (sceneLoadHoldRef.current && !stopped) await new Promise((r) => window.setTimeout(r, 500));
          if (stopped) return;
          // (false: the Mac is still making its small copy, or it failed; asked again in a moment)
          if (!(await loadHookSceneBlob(docId, clip, scene.url))) missing += 1;
        }
        if (missing === 0) return;
        await new Promise((r) => window.setTimeout(r, 2000));
      }
    })();
    return () => {
      stopped = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, usedClipsKey, scenes.length]);
  // A scene arriving (downloaded here or by the editor's viewer) shows at once
  useEffect(() => subscribeHookSceneBlobs(() => setScenesLoaded((n) => n + 1)), []);

  useEffect(() => {
    const el = lanesRef.current;
    if (!el || !open) return;
    const measure = () => setLanesWidth(Math.max(320, el.clientWidth));
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [open, tab]);

  // ---------------------------------------------------------------------------------------------------
  // Script: Gemini writes it, the page shows it to be reviewed, the Mac turns it into pieces
  // ---------------------------------------------------------------------------------------------------
  const askGemini = async () => {
    if (!docId || busy) return;
    setBusy('script');
    try {
      const resp = await fetch(hookApi(`/api/hook-block/order?docId=${encodeURIComponent(docId)}`), { cache: 'no-store' });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok || !data.prompt) throw new Error(data?.error || 'La Mac no pudo preparar el pedido.');
      const docChatUrl = String(doc?.geminiChatUrl || doc?.promptConfig?.GEMINI_CHAT_URL || '').trim();
      const useDocChat = Boolean(docChatUrl);
      const payload: any = {
        action: 'SEND_PROMPT',
        prompt: String(data.prompt),
        stageNumber: HOOK_GEMINI_STAGE,
        taskType: 'VIRAL_CLIPS',
        docId,
        videoName: useDocChat ? String(doc?.geminiChatTitle || doc?.title || '') : '',
        deepResearchVideoName: '',
        geminiChatUrl: useDocChat ? docChatUrl : '',
        geminiDeepResearchChatUrl: '',
        notebookName: useDocChat ? 'Huellas de la Humanidad' : '',
        standaloneNewChat: !useDocChat,
        noNotebook: !useDocChat,
        enableHighModel: false,
        enableArgonLow: true,
        enableCarbonLow: true,
        preferredModel: 'CARBON_4_LOW',
        thinkingLevel: 'LOW',
        enableDeepResearch: false,
        enableCreateImage: false,
        autoSubmit: true,
        focusTab: false,
      };
      const since = Date.now();
      if (isHuellasExtensionDetected()) {
        sendCommandToWebBridge('GEMINI', payload);
        notify('✍️ Pedido a Gemini: el guion del gancho. Cuando responda, aparecerá aquí para revisarlo.');
      } else {
        const sent = await fetch(hookApi('/api/viral-clips/gemini-order'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ docId, payload }),
        });
        const ok = await sent.json().catch(() => null);
        if (!sent.ok || !ok?.ok) throw new Error(ok?.error || 'La Mac no responde: desde este dispositivo Gemini se pide a través de la Mac.');
        notify('📡 Pedido entregado a la Mac: su Chrome se lo pasa a Gemini. El guion llegará aquí solo.');
      }
      setWaitingScriptSince(since);
    } catch (e: any) {
      notify(`⚠️ ${String(e?.message || e)}`);
    } finally {
      setBusy('');
    }
  };

  const askGeminiConcept = async () => {
    if (!docId || busy) return;
    setBusy('concept');
    try {
      const resp = await fetch(hookApi(`/api/hook-block/concept-order?docId=${encodeURIComponent(docId)}`), { cache: 'no-store' });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok || !data.prompt) throw new Error(data?.error || 'La Mac no pudo preparar el pedido del concepto.');
      const docChatUrl = String(doc?.geminiChatUrl || doc?.promptConfig?.GEMINI_CHAT_URL || '').trim();
      const useDocChat = Boolean(docChatUrl);
      const payload: any = {
        action: 'SEND_PROMPT',
        prompt: String(data.prompt),
        stageNumber: HOOK_GEMINI_STAGE,
        taskType: 'VIRAL_CLIPS',
        docId,
        videoName: useDocChat ? String(doc?.geminiChatTitle || doc?.title || '') : '',
        deepResearchVideoName: '',
        geminiChatUrl: useDocChat ? docChatUrl : '',
        geminiDeepResearchChatUrl: '',
        notebookName: useDocChat ? 'Huellas de la Humanidad' : '',
        standaloneNewChat: !useDocChat,
        noNotebook: !useDocChat,
        enableHighModel: false,
        enableArgonLow: true,
        enableCarbonLow: true,
        preferredModel: 'CARBON_4_LOW',
        thinkingLevel: 'LOW',
        enableDeepResearch: false,
        enableCreateImage: false,
        autoSubmit: true,
        focusTab: false,
      };
      const since = Date.now();
      const scopeHint = data.hasScenes
        ? `${data.sceneCount} escenas y ${data.priorCount} ganchos previos`
        : `el guion/historia y ${data.priorCount} ganchos previos`;
      if (isHuellasExtensionDetected()) {
        sendCommandToWebBridge('GEMINI', payload);
        notify(`🎨 Pedido a Gemini: concepto único de gancho (usando ${scopeHint}). Aparecerá aquí al responder.`);
      } else {
        const sent = await fetch(hookApi('/api/viral-clips/gemini-order'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ docId, payload }),
        });
        const ok = await sent.json().catch(() => null);
        if (!sent.ok || !ok?.ok) throw new Error(ok?.error || 'La Mac no responde: desde este dispositivo Gemini se pide a través de la Mac.');
        notify(`📡 Pedido entregado a la Mac: Gemini diseñará un concepto único (usando ${scopeHint}).`);
      }
      setWaitingConceptSince(since);
    } catch (e: any) {
      notify(`⚠️ ${String(e?.message || e)}`);
    } finally {
      setBusy('');
    }
  };

  const copyConceptBrief = async () => {
    if (!concept) return;
    const text = formatHookConceptBrief(concept, String(doc?.title || doc?.publishTitle || docId), docId);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedConcept(true);
      notify('📋 Concepto único copiado. Pégalo en el chat para diseñarlo a medida para este documental.');
      window.setTimeout(() => setCopiedConcept(false), 2500);
    } catch {
      notify('⚠️ No se pudo copiar automáticamente al portapapeles.');
    }
  };

  const clearConcept = async () => {
    if (!docId || busy) return;
    try {
      await fetch(hookApi('/api/hook-block/concept'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, clear: true }),
      });
      setConcept(null);
    } catch (e: any) {
      notify(`⚠️ No se pudo limpiar el concepto: ${String(e?.message || e)}`);
    }
  };

  const saveRecipe = async (): Promise<boolean> => {
    if (!recipe) return false;
    try {
      const resp = await fetch(hookApi('/api/hook-block/recipe'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, recipe }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'sin respuesta');
      if (data.draft?.recipe) setRecipe(data.draft.recipe);
      setRecipeDirty(false);
      return true;
    } catch (e: any) {
      notify(`⚠️ El guion no se guardó: ${String(e?.message || e)}`);
      return false;
    }
  };

  const buildPieces = async () => {
    if (!recipe || busy || jobRunning) return;
    if (hook?.editedByHand && !window.confirm('Este gancho tiene cambios hechos a mano.\n\nSi lo creas de nuevo desde el guion, esos cambios se pierden. ¿Continuar?')) return;
    setBusy('build');
    try {
      if (recipeDirty && !(await saveRecipe())) return;
      const resp = await fetch(hookApi('/api/hook-block/build'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'La Mac no pudo empezar.');
      setSound(null);
      await load(false);
    } catch (e: any) {
      notify(`⚠️ ${String(e?.message || e)}`);
    } finally {
      setBusy('');
    }
  };

  const renderVideo = async () => {
    if (busy || jobRunning || !hook) return;
    setBusy('render');
    try {
      const resp = await fetch(hookApi('/api/hook-block/render'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId,
          // The subtitles' look goes with the order, so the video is written as the editor shows them
          captions: props.captions ? { style: props.captions.style, textCase: props.captions.textCase, maxChars: props.captions.maxChars } : false,
        }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'La Mac no pudo empezar.');
      await load(false);
    } catch (e: any) {
      notify(`⚠️ ${String(e?.message || e)}`);
    } finally {
      setBusy('');
    }
  };

  const makeSong = async () => {
    if (busy) return;
    if (!isHuellasExtensionDetected()) {
      notify('⚠️ La canción se crea desde Chrome de la Mac, con la extensión de Huellas. Abre esta página allí.');
      return;
    }
    if ((window as any).__HUELLAS_SUNO_TRACK_BUSY__) {
      notify('⚠️ Ahora se está creando una canción del documental (Etapa 8). Cuando termine, vuelve a pedir la del gancho.');
      return;
    }
    // A trailer's song comes back under the same track number: one at a time
    if (Number((window as any).__HUELLAS_TRAILER_SONG_SLOT__) || (window as any).__HUELLAS_TRAILER_SONG_RELAY__) {
      notify('⚠️ Ahora se está creando la canción de un tráiler. Cuando termine, vuelve a pedir la del gancho.');
      return;
    }
    // Use strictly the visible text field so clearing it never silently revives an old recipe prompt.
    const styles = String(songPromptText || '').trim();
    if (!styles) {
      notify('⚠️ Escribe el pedido de la canción (en inglés) antes de crearla.');
      return;
    }
    if (!extensionSupportsSongVersions()) {
      notify('⚠️ La extensión de Huellas en Chrome está desactualizada. Recárgala antes de pedir la canción para no gastar créditos ni cancelar otro pedido.');
      return;
    }
    const engineName = musicEngineName(songEngine);
    if (!window.confirm(`Se pedirá a ${engineName} una canción para este gancho (gasta créditos de tu plan de ${engineName}).\n\n¿Continuar?`)) return;
    setBusy('song');
    (window as any).__HUELLAS_HOOK_SONG_BUSY__ = true;
    setSongNote(`Pidiendo la canción a ${engineName}…`);
    const safeName = String(doc?.title || 'Documental')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40);
    try {
      const orderId = `hook_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      // Register this orderId on the server FIRST; abort before calling Suno/Flow Music if registration fails
      // so we never spend credits on a song the server would reject.
      const regResp = await fetch(hookApi('/api/hook-block/music'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, registerOrderId: true, orderId }),
      }).catch(() => null);
      const regData = regResp ? await regResp.json().catch(() => null) : null;
      if (!regResp || !regResp.ok || !regData?.ok || regData?.activeOrderId !== orderId) {
        notify('⚠️ No se pudo registrar el pedido en la Mac antes de crear la canción. No se enviará para no gastar créditos.');
        return;
      }
      const res = await requestSongVersions(
        {
          action: 'SEND_PROMPT',
          engine: songEngine,
          orderId,
          prompt: flowMusicPrompt(styles, HOOK_SONG_LENGTH),
          stylePrompt: /no vocals/i.test(styles) ? styles : `${styles}, 100% instrumental, no vocals`,
          lyricsPrompt: '',
          durationLabel: HOOK_SONG_LENGTH,
          songTitle: `Gancho_${safeName}_${String(Date.now()).slice(-6)}`,
          reuseExistingTitleMatch: false,
          captureBothVersions: songEngine === 'SUNO',
          trackNumber: HOOK_SONG_TRACK,
          trackTitle: 'Gancho',
          autoSubmit: true,
          focusTab: true,
        },
        setSongNote
      );
      setSongNote('Canción recibida; guardándola en la Mac…');
      const saveBody = {
        docId,
        orderId: res.orderId,
        versions: res.versions,
        expectedTotal: res.expectedTotal,
      };
      let resp = await fetch(hookApi('/api/hook-block/music'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(saveBody),
      });
      let data = await resp.json().catch(() => null);
      if (resp.status === 422 && data?.validVersions?.length > 0) {
        const keep = window.confirm(
          `${String(data.error || 'Solo llegó parte de la pareja.')}\n\n¿Quieres guardar solo las versiones válidas recibidas (${data.validVersions.length} de ${res.expectedTotal})? Si cancelas, se conserva la canción anterior.`
        );
        if (!keep) {
          notify('Se conservó la canción anterior sin cambios.');
          return;
        }
        resp = await fetch(hookApi('/api/hook-block/music'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...saveBody, allowIncomplete: true }),
        });
        data = await resp.json().catch(() => null);
      }
      if (!resp.ok || !data?.ok) throw String(data?.error || 'La Mac no pudo guardar la canción.');
      const fresh = await load(false);
      if (fresh?.hook) setHook(normalizeHookBlock(fresh.hook));
      announceHookChange(docId, fresh?.hook ? normalizeHookBlock(fresh.hook) : hookRef.current);
      setSound(null);
      void refreshSound();
      const savedCount = Number(data.savedCount) || (Array.isArray(data.songVersions) ? data.songVersions.length : res.versions.length);
      notify(
        data.incomplete
          ? `⚠️ Se guardó ${savedCount} de ${Number(data.expectedTotal) || res.expectedTotal} versiones recibidas.`
          : savedCount > 1
            ? `✅ Canción guardada con sus ${savedCount} versiones de Suno.`
            : '✅ Canción del gancho guardada.'
      );
    } catch (why) {
      notify(`⚠️ ${String(why)}`);
    } finally {
      (window as any).__HUELLAS_HOOK_SONG_BUSY__ = false;
      setSongNote('');
      setBusy('');
    }
  };

  const selectSongVersion = async (version: number) => {
    if (busy) return;
    setBusy('song');
    try {
      const resp = await fetch(hookApi('/api/hook-block/music'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId,
          selectVersion: version,
          ...(server?.songPairId ? { pairId: server.songPairId } : {}),
        }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'No se pudo cambiar la versión.');
      const fresh = await load(false);
      if (fresh?.hook) setHook(normalizeHookBlock(fresh.hook));
      announceHookChange(docId, fresh?.hook ? normalizeHookBlock(fresh.hook) : hookRef.current);
      setSound(null);
      void refreshSound();
      notify(`✅ Versión ${version} seleccionada.`);
    } catch (e: any) {
      notify(`⚠️ ${String(e?.message || e)}`);
    } finally {
      setBusy('');
    }
  };

  useEffect(() => {
    const srcPrompt = String(recipe?.musicPrompt || hook?.musicPrompt || hook?.recipe?.musicPrompt || '');
    setSongPromptText((prev) => (prev === '' || !recipeDirty ? srcPrompt : prev));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId, recipe?.musicPrompt, hook?.musicPrompt, hook?.recipe?.musicPrompt]);

  const removeSong = async () => {
    if (busy || !window.confirm('¿Quitar la canción del gancho y volver a la música provisional?')) return;
    setBusy('song');
    try {
      await fetch(hookApi('/api/hook-block/music'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId,
          remove: true,
          ...(server?.songPairId ? { pairId: server.songPairId } : {}),
        }),
      });
      await load(false);
      announceHookChange(docId, hookRef.current);
      setSound(null);
      void refreshSound();
    } finally {
      setBusy('');
    }
  };

  const speakLine = async (piece: HookAudioPiece, text: string) => {
    if (busy || !hook) return;
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean.length < 2) return;
    setBusy('voice');
    try {
      const voices = hook.audio.filter((p) => p.kind === 'voice').sort((a, b) => a.startSec - b.startSec);
      const first = voices[0]?.id === piece.id;
      const resp = await fetch(hookApi('/api/hook-block/voice'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, text: clean, mood: 'tour' }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) throw new Error(data?.error || 'La voz no respondió.');
      change((d) => {
        const p = d.audio.find((a) => a.id === piece.id);
        if (!p) return;
        p.text = String(data.text || clean);
        p.voiceKey = String(data.voiceKey);
        p.durSec = Number(data.durSec) || p.durSec;
      });
      notify('✅ Frase grabada.');
    } catch (e: any) {
      notify(`⚠️ ${String(e?.message || e)}`);
    } finally {
      setBusy('');
    }
  };

  // ---------------------------------------------------------------------------------------------------
  // Lanes
  // ---------------------------------------------------------------------------------------------------
  const scale = total > 0 ? lanesWidth / total : 30;
  const dragRef = useRef<{ lane: 'audio' | 'word'; id: string; startX: number; orig: number; moved: boolean } | null>(null);
  const onPieceDown = (e: React.PointerEvent, lane: 'audio' | 'word', id: string, orig: number) => {
    e.stopPropagation();
    setSelection({ lane, id });
    dragRef.current = { lane, id, startX: e.clientX, orig, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const onPieceMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || !hookRef.current) return;
    const dx = e.clientX - drag.startX;
    if (!drag.moved && Math.abs(dx) < 3) return;
    drag.moved = true;
    const next = hookFrameSec(clamp(drag.orig + dx / scale, 0, Math.max(0, total - 0.05)));
    // Shown while dragging; kept when the finger lifts
    setHook((prev) => {
      if (!prev) return prev;
      const copy: HookBlock = { ...prev, audio: prev.audio.map((a) => ({ ...a })), words: prev.words.map((w) => ({ ...w })) };
      const list: Array<{ id: string; startSec: number }> = drag.lane === 'audio' ? copy.audio : copy.words;
      const p = list.find((x) => x.id === drag.id);
      if (p) p.startSec = next;
      return copy;
    });
  };
  const onPieceUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag?.moved) return;
    const moved = hookRef.current;
    if (!moved) return;
    const list: Array<{ id: string; startSec: number }> = drag.lane === 'audio' ? moved.audio : moved.words;
    const at = list.find((x) => x.id === drag.id)?.startSec ?? drag.orig;
    // Put back, then changed through `change` so the move can be undone
    setHook((prev) => {
      if (!prev) return prev;
      const copy: HookBlock = { ...prev, audio: prev.audio.map((a) => ({ ...a })), words: prev.words.map((w) => ({ ...w })) };
      const back: Array<{ id: string; startSec: number }> = drag.lane === 'audio' ? copy.audio : copy.words;
      const p = back.find((x) => x.id === drag.id);
      if (p) p.startSec = drag.orig;
      hookRef.current = copy;
      return copy;
    });
    window.setTimeout(
      () =>
        change((d) => {
          const target: Array<{ id: string; startSec: number }> = drag.lane === 'audio' ? d.audio : d.words;
          const p = target.find((x) => x.id === drag.id);
          if (p) p.startSec = at;
        }),
      0
    );
  };

  const onLaneClick = (e: React.MouseEvent) => {
    const el = lanesRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    seek((e.clientX - rect.left) / scale);
  };

  // The spoken lines as subtitles (the documentary's own look)
  const captionList = useMemo(
    () => (props.captions ? hookCaptions(hook, { maxChars: props.captions.maxChars, textCase: props.captions.textCase }) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hook, props.captions?.maxChars, props.captions?.textCase, Boolean(props.captions)]
  );
  const activeCaption = captionList.find((c) => clock >= c.startSec && clock < c.endSec) || null;
  const usedClipList = usedClipsKey ? usedClipsKey.split(',').map((n) => Number(n)) : [];
  const usedClipsCount = usedClipList.length;
  const scenesLoadedHere = scenesLoaded >= 0 ? usedClipList.filter((n) => Boolean(hookSceneBlobUrl(docId, n))).length : 0;
  const curIdx = pieceIndexAt(clock);

  const addSfx = (kind: HookSfxKind) =>
    change((d) => {
      const id = newHookId('a');
      d.audio.push({ id, kind: 'sfx', sfx: kind, startSec: r3(clockRef.current), volume: 0.8, pan: 0 });
      setSelection({ lane: 'audio', id });
    });
  const addWord = () =>
    change((d) => {
      const id = newHookId('w');
      d.words.push({ id, text: 'PALABRA', startSec: r3(clockRef.current), durSec: 2.5 });
      setSelection({ lane: 'word', id });
    });
  const addVoice = () =>
    change((d) => {
      const id = newHookId('a');
      d.audio.push({ id, kind: 'voice', startSec: r3(clockRef.current), volume: 1, text: 'Escribe aquí la frase', durSec: 2 });
      setSelection({ lane: 'audio', id });
    });

  // ---------------------------------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------------------------------
  if (!docId) return null;
  const hasHook = Boolean(hook && hook.video.length > 0);
  const job = server?.job?.status === 'running' ? server.job : null;

  const openHook = () => {
    setOpen(true);
    if (!hasHook) setTab('script');
  };
  const statusText = macDown ? (
    <span className="text-rose-300">La Mac no responde: el gancho se edita con la Mac encendida.</span>
  ) : hasHook ? (
    <span className="text-slate-300">
      {formatHookClock(total)} · {hook!.video.length} planos ·{' '}
      {!isHookBlockShown(props.doc)
        ? 'desactivado: no sale en el video (casilla «Gancho» junto a Intro y Outro)'
        : isOfficialIntroShown(props.doc)
        ? 'va delante del Intro; el documental empieza después'
        : 'va delante del documental (sin Intro)'}
    </span>
  ) : (
    <span className="text-slate-300">Opción C: este documental abre con un gancho y todavía no lo tiene.</span>
  );
  const bar =
    props.layout === 'inspector' ? (
      <div className="w-full shrink-0 rounded-lg border border-amber-500/30 bg-[#15100a] px-2 py-1.5 text-[10px] text-amber-100 space-y-1">
        <div className="flex items-center justify-between gap-1">
          <span className="font-black uppercase tracking-wider text-amber-300 truncate">🎣 Gancho de apertura</span>
          {job && (
            <span className="px-1.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/50 font-mono shrink-0" title={job.step}>
              {job.pct}%
            </span>
          )}
        </div>
        <div className="leading-snug">{statusText}</div>
        <button type="button" className={`${btnAmber} w-full justify-center`} onClick={openHook}>
          {hasHook ? '✏️ Abrir el gancho' : '➕ Crear el gancho'}
        </button>
      </div>
    ) : (
    <div className="w-full shrink-0 px-2 py-1 bg-[#15100a] border-t border-amber-500/30 flex items-center gap-2 text-[11px] text-amber-100 overflow-x-auto whitespace-nowrap">
      <span className="font-black uppercase tracking-wider text-amber-300">🎣 Gancho de apertura</span>
      {statusText}
      {job && (
        <span className="px-2 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/50 font-mono">
          {job.step} · {job.pct}%
        </span>
      )}
      <button type="button" className={btnAmber} onClick={openHook}>
        {hasHook ? '✏️ Abrir el gancho' : '➕ Crear el gancho'}
      </button>
    </div>
    );

  if (!open) return bar;

  const pickerPiece = scenePickerFor ? hook?.video.find((p) => p.id === scenePickerFor) : null;
  const filteredScenes = scenes.filter((s) => {
    const q = sceneFilter.trim().toLowerCase();
    if (!q) return true;
    return String(s.clip) === q || `${s.image} ${s.voice}`.toLowerCase().includes(q);
  });

  const laneRow = (key: string, height: number, children: React.ReactNode) => (
    <div className="flex items-stretch gap-1" key={key}>
      <div className="w-20 shrink-0 text-[10px] font-bold text-slate-400 flex items-center">{LANE_LABEL[key]}</div>
      <div className="relative flex-1 bg-[#090806] border border-slate-800 rounded overflow-hidden" style={{ height }}>
        {children}
      </div>
    </div>
  );

  const audioLane = (kind: 'voice' | 'sfx' | 'music', height: number) =>
    laneRow(
      kind,
      height,
      (hook?.audio || [])
        .filter((p) => p.kind === kind)
        .map((p) => {
          const span = hookAudioSpan(p);
          const sel = selection?.lane === 'audio' && selection.id === p.id;
          const color = kind === 'voice' ? 'bg-sky-600/70 border-sky-300' : kind === 'sfx' ? 'bg-rose-600/60 border-rose-300' : 'bg-emerald-700/60 border-emerald-300';
          return (
            <div
              key={p.id}
              onPointerDown={(e) => onPieceDown(e, 'audio', p.id, p.startSec)}
              onPointerMove={onPieceMove}
              onPointerUp={onPieceUp}
              onPointerCancel={onPieceUp}
              onClick={(e) => e.stopPropagation()}
              title={kind === 'voice' ? p.text : kind === 'sfx' ? HOOK_SFX_LABEL[p.sfx as HookSfxKind] : 'Música del gancho'}
              style={{ left: Math.max(0, span.startSec * scale), width: Math.max(8, span.durSec * scale), touchAction: 'none' }}
              className={`absolute top-0.5 bottom-0.5 rounded border px-1 text-[9px] leading-tight text-white overflow-hidden cursor-grab select-none ${color} ${sel ? 'ring-2 ring-amber-300 z-10' : ''}`}
            >
              {kind === 'voice' ? p.text : kind === 'sfx' ? HOOK_SFX_LABEL[p.sfx as HookSfxKind] : server?.song ? '🎵 Canción del gancho' : '🎵 Música provisional'}
            </div>
          );
        })
    );

  return (
    <>
      {bar}
      {/* On document.body: inside the inspector (closed or a narrow overlay on the iPhone) it was cut. On small screens
          the whole editor scrolls instead of cramming the player, the side panel and the lanes into one screen. */}
      {createPortal(
      <div
        className="fixed inset-0 z-[300] bg-black/85 overflow-y-auto overscroll-contain lg:overflow-hidden lg:flex lg:items-stretch lg:justify-center p-1 sm:p-3"
        style={{
          paddingTop: 'max(4px, env(safe-area-inset-top))',
          paddingBottom: 'max(4px, env(safe-area-inset-bottom))',
          paddingLeft: 'max(4px, env(safe-area-inset-left))',
          paddingRight: 'max(4px, env(safe-area-inset-right))',
        }}
        data-keep-clip-selection="true"
        data-editor-keys-off="true"
      >
        <div className="w-full max-w-[1500px] mx-auto min-h-full lg:min-h-0 bg-[#0e0c09] border border-amber-500/40 rounded-xl flex flex-col lg:overflow-hidden text-slate-200">
          {/* Header */}
          <div className="px-3 py-2 bg-[#15100a] border-b border-slate-800 flex items-center gap-2 flex-wrap">
            <span className="text-sm font-black text-amber-300">🎣 Gancho de apertura</span>
            <span className="text-[11px] text-slate-400">
              {hasHook ? `${formatHookClock(total)} · recorrido rápido por el documental: una escena sola, las frases sobre planos que cambian cada pocos segundos, un momento de asombro con música y la pregunta final; se va a negro y entra ${isOfficialIntroShown(props.doc) ? 'el Intro' : 'el documental (sin Intro)'}` : 'todavía sin piezas'}
            </span>
            <div className="ml-auto flex items-center gap-1.5 flex-wrap">
              <button type="button" className={tab === 'pieces' ? btnAmber : btnDark} onClick={() => setTab('pieces')} disabled={!hasHook}>
                🎞️ Piezas
              </button>
              <button type="button" className={tab === 'script' ? btnAmber : btnDark} onClick={() => setTab('script')}>
                ✍️ Guion
              </button>
              <button type="button" className={btnDark} onClick={() => setOpen(false)}>
                ✖ Cerrar
              </button>
            </div>
          </div>
          {job && (
            <div className="px-3 py-1 bg-amber-500/10 border-b border-amber-500/30 text-[11px] text-amber-100 flex items-center gap-2">
              <div className="flex-1 h-1.5 rounded bg-slate-800 overflow-hidden">
                <div className="h-full bg-amber-400" style={{ width: `${job.pct}%` }} />
              </div>
              <span className="font-mono">
                {job.step} · {job.pct}%
              </span>
            </div>
          )}

          {tab === 'script' && (
            <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3 text-[12px]">
              {/* Concepto único a medida (Opción 1: Gemini propone según historia/época/lugar sin repetir anteriores) */}
              <div className="rounded-xl border border-fuchsia-500/35 bg-fuchsia-950/15 p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div>
                    <div className="text-[11px] font-black uppercase tracking-wider text-fuchsia-300">
                      🎨 Concepto único del gancho (a medida para este documental)
                    </div>
                    <p className="text-[11px] text-slate-400">
                      Gemini diseña un tipo y estilo irrepetible según la historia, época y lugar (revisando los ganchos anteriores para no repetir) para diseñarlo juntos a medida.
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button
                      type="button"
                      className={`${btn} bg-fuchsia-500 hover:bg-fuchsia-400 border-fuchsia-300 text-slate-950`}
                      onClick={askGeminiConcept}
                      disabled={Boolean(busy) || Boolean(waitingConceptSince)}
                    >
                      {waitingConceptSince
                        ? '⏳ Gemini diseñando concepto…'
                        : concept
                        ? '🔄 Pedir otro concepto único a Gemini'
                        : '🎨 Pedir concepto único a Gemini'}
                    </button>
                    {concept && (
                      <>
                        <button type="button" className={btnDark} onClick={() => void copyConceptBrief()}>
                          {copiedConcept ? '✅ Copiado' : '📋 Copiar concepto para diseñarlo'}
                        </button>
                        <button type="button" className={btnRed} onClick={() => void clearConcept()} title="Borrar el concepto guardado">
                          🗑
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {concept && (
                  <div className="space-y-2 pt-2 border-t border-fuchsia-500/20">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[13px] font-black text-fuchsia-200">{concept.title}</span>
                      <span className="px-2 py-0.5 rounded bg-fuchsia-500/20 border border-fuchsia-400/40 text-[10px] font-bold text-fuchsia-100">
                        {concept.hookType}
                      </span>
                      {concept.estimatedSec && (
                        <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-[10px] font-mono text-slate-300">
                          ~{concept.estimatedSec}s
                        </span>
                      )}
                      {concept.closingWord && (
                        <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-400/40 text-[10px] font-black text-amber-200">
                          Cierre: {concept.closingWord}
                        </span>
                      )}
                    </div>
                    {concept.whyThisDoc && (
                      <p className="text-[11px] text-slate-200 leading-relaxed">
                        <strong className="text-fuchsia-300">Por qué solo encaja aquí:</strong> {concept.whyThisDoc}
                      </p>
                    )}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                      {concept.visualDevice && (
                        <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2 text-[11px] text-slate-200">
                          <div className="text-[10px] font-black uppercase text-sky-300 mb-0.5">🎬 Diseño visual y montaje</div>
                          {concept.visualDevice}
                        </div>
                      )}
                      {concept.soundAndMusic && (
                        <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2 text-[11px] text-slate-200">
                          <div className="text-[10px] font-black uppercase text-emerald-300 mb-0.5">🎵 Sonido, voz y música</div>
                          {concept.soundAndMusic}
                        </div>
                      )}
                    </div>
                    {concept.customNotes && (
                      <div className="rounded-lg bg-amber-950/25 border border-amber-500/35 p-2 text-[11px] text-amber-100">
                        <strong className="text-amber-300">✨ Recurso especial a diseñar a medida:</strong> {concept.customNotes}
                      </div>
                    )}
                    {concept.beats.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[10px] font-black uppercase text-slate-400">Escaleta segundo a segundo</div>
                        <div className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-slate-950/60">
                          {concept.beats.map((b, bi) => (
                            <div key={bi} className="p-2 text-[11px] space-y-0.5">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-mono font-black text-fuchsia-300">{b.timeRange}</span>
                                {b.clips && b.clips.length > 0 && (
                                  <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 font-mono text-[10px] text-amber-300">
                                    Clips: {b.clips.join(', ')}
                                  </span>
                                )}
                                {b.textOnScreen && (
                                  <span className="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-400/35 text-[10px] font-bold text-sky-200">
                                    Texto: {b.textOnScreen}
                                  </span>
                                )}
                              </div>
                              <div className="text-slate-200">{b.visual}</div>
                              {b.voiceLine && <div className="text-amber-200/95 italic">🎙️ «{b.voiceLine}»</div>}
                              {b.sound && <div className="text-slate-400 text-[10px]">🔊 {b.sound}</div>}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <button type="button" className={btnAmber} onClick={askGemini} disabled={Boolean(busy) || Boolean(waitingScriptSince)}>
                  {waitingScriptSince ? '⏳ Esperando a Gemini…' : recipe ? '🔄 Pedir otro guion a Gemini' : '✍️ Pedir el guion a Gemini'}
                </button>
                <button type="button" className={btnAmber} onClick={buildPieces} disabled={!recipe || Boolean(busy) || Boolean(job)}>
                  {hasHook ? '🎬 Crear las piezas de nuevo' : '🎬 Crear las piezas'}
                </button>
                {recipeDirty && (
                  <button type="button" className={btnDark} onClick={() => void saveRecipe()}>
                    💾 Guardar cambios del guion
                  </button>
                )}
                <span className="text-[11px] text-slate-400">Paso 1: Gemini escribe el guion y lo revisas. Paso 2: la Mac graba la voz y coloca las piezas.</span>
              </div>
              {!recipe && <p className="text-slate-400">Todavía no hay guion. Pídeselo a Gemini: usa las escenas de este documental que están en la Mac.</p>}
              {recipe && (
                <div className="space-y-3">
                  <div className="space-y-2">
                    <div className="text-[11px] font-black text-amber-300 uppercase">Frases (recorren el documental en orden; la segunda va sobre la progresión con el año; la última, una pregunta abierta)</div>
                    {recipe.lines.map((line, i) => (
                      <div key={i} className="grid grid-cols-1 md:grid-cols-[1fr_220px] gap-2 bg-slate-950/60 border border-slate-800 rounded p-2">
                        <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold">
                          Frase {i + 1}
                          <textarea
                            rows={2}
                            value={line.text}
                            onChange={(e) => {
                              const v = e.target.value;
                              setRecipe((r) => (r ? { ...r, lines: r.lines.map((l, k) => (k === i ? { ...l, text: v } : l)) } : r));
                              setRecipeDirty(true);
                            }}
                            className={field}
                          />
                        </label>
                        <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold">
                          Escenas (números)
                          <input
                            value={line.clips.join(', ')}
                            onChange={(e) => {
                              const v = parseNums(e.target.value);
                              setRecipe((r) => (r ? { ...r, lines: r.lines.map((l, k) => (k === i ? { ...l, clips: v } : l)) } : r));
                              setRecipeDirty(true);
                            }}
                            className={field}
                          />
                        </label>
                      </div>
                    ))}
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold">
                      Escena del arranque sin voz (un objeto o un gesto)
                      <input
                        value={recipe.opening.join(', ')}
                        onChange={(e) => {
                          const v = parseNums(e.target.value);
                          setRecipe((r) => (r ? { ...r, opening: v } : r));
                          setRecipeDirty(true);
                        }}
                        className={field}
                      />
                    </label>
                    <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold">
                      Escenas de reserva (por si a una frase le faltan)
                      <input
                        value={recipe.burst.join(', ')}
                        onChange={(e) => {
                          const v = parseNums(e.target.value);
                          setRecipe((r) => (r ? { ...r, burst: v } : r));
                          setRecipeDirty(true);
                        }}
                        className={field}
                      />
                    </label>
                    <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold">
                      Palabra del final (una sola)
                      <input
                        value={recipe.words[0] || ''}
                        onChange={(e) => {
                          const v = e.target.value.toUpperCase();
                          setRecipe((r) => (r ? { ...r, words: v.trim() ? [v] : [] } : r));
                          setRecipeDirty(true);
                        }}
                        className={field}
                      />
                    </label>
                    <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold">
                      Progresión en el tiempo: escena = año, separadas por coma (ej. 12 = 1929, 40 = 1930)
                      <input
                        value={(recipe.progress || []).map((s) => `${s.clip} = ${s.label}`).join(', ')}
                        onChange={(e) => {
                          const v = e.target.value
                            .split(',')
                            .map((part) => {
                              const [clipTxt, ...rest] = part.split('=');
                              return { clip: Math.round(Number(clipTxt.trim())), label: rest.join('=').trim().toUpperCase() };
                            })
                            .filter((x) => Number.isFinite(x.clip) && x.clip > 0);
                          setRecipe((r) => (r ? { ...r, progress: v } : r));
                          setRecipeDirty(true);
                        }}
                        className={field}
                      />
                    </label>
                  </div>
                </div>
              )}
              <div className="space-y-2 border-t border-slate-800 pt-2">
                <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold">
                  Pedido de la canción (en inglés — siempre visible, también con video propio)
                  <textarea
                    rows={2}
                    placeholder="Describe tono, velocidad, instrumentos, pausa y final suave..."
                    value={songPromptText}
                    onChange={(e) => {
                      const v = e.target.value;
                      setSongPromptText(v);
                      if (recipe) {
                        setRecipe((r) => (r ? { ...r, musicPrompt: v } : r));
                        setRecipeDirty(true);
                      }
                      if (hookRef.current) {
                        change((d) => {
                          d.musicPrompt = v.trim() || undefined;
                        });
                      }
                    }}
                    className={field}
                  />
                </label>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[11px] font-black text-amber-300 uppercase">Canción</span>
                  <span className="text-[11px] text-slate-300">{server?.song ? 'Este gancho tiene su propia canción.' : 'Suena la música provisional (hecha por la app).'}</span>
                  <button type="button" className={btnDark} onClick={() => void makeSong()} disabled={Boolean(busy)}>
                    {server?.song ? '🔄 Otra canción' : '🎵 Crear la canción'}
                  </button>
                  <MusicEnginePicker value={songEngine} onChange={setSongEngine} disabled={Boolean(busy)} />
                  {server?.song && (
                    <button type="button" className={btnRed} onClick={() => void removeSong()} disabled={Boolean(busy)}>
                      Quitar canción
                    </button>
                  )}
                  {songNote && <span className="text-[11px] text-amber-200">{songNote}</span>}
                </div>
                {server?.songVersions && server.songVersions.length > 1 && (
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/60 p-2">
                    <span className="text-[10px] font-bold text-slate-400 uppercase">Versiones de Suno:</span>
                    {server.songVersions.map((sv) => (
                      <div key={sv.version} className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={Boolean(busy) || sv.active}
                          onClick={() => void selectSongVersion(sv.version)}
                          className={sv.active ? btnAmber : btnDark}
                        >
                          {sv.active ? `✅ Versión ${sv.version}` : `Usar versión ${sv.version}`}
                        </button>
                        <audio controls preload="none" src={hookApi(sv.url)} className="h-7 w-40" />
                      </div>
                    ))}
                  </div>
                )}
                {hook && (
                  <div className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-950/60 p-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[10px] font-black text-sky-300 uppercase">Silencios de la música</span>
                      <span className="text-[10px] text-slate-400">Van atados al segundo del gancho (no cambian la canción original ni la voz).</span>
                      <button
                        type="button"
                        className={btnDark}
                        onClick={() => {
                          const proposed = suggestHookMusicSilences(hook);
                          if (proposed.length === 0) {
                            setSilenceProposal([]);
                            notify('⚠️ No hay huecos sin voz suficientes para proponer un silencio.');
                            return;
                          }
                          setSilenceProposal(proposed);
                        }}
                      >
                        ✨ Proponer según la voz
                      </button>
                      <button
                        type="button"
                        className={btnDark}
                        onClick={() => {
                          const maxT = Math.max(2, total);
                          const fromSec = Math.min(maxT - 1.5, Math.max(0, Number((maxT * 0.45).toFixed(1))));
                          const toSec = Math.min(maxT, Number((fromSec + 6).toFixed(1)));
                          change((d) => {
                            d.musicSilences = [
                              ...(d.musicSilences || []),
                              { id: newHookId('ms'), fromSec, toSec, fadeSec: 1.8, dropDb: 20 },
                            ];
                          });
                        }}
                      >
                        + Añadir silencio
                      </button>
                    </div>
                    {silenceProposal.length > 0 && (
                      <div className="rounded border border-amber-500/40 bg-amber-500/10 p-2 space-y-1.5 text-[10px]">
                        <div className="font-bold text-amber-200">
                          Propuesta según la voz (tus silencios actuales no cambian hasta que elijas):
                        </div>
                        {silenceProposal.map((p, idx) => (
                          <div key={idx} className="text-amber-100">
                            • {p.fromSec.toFixed(1)} s – {p.toSec.toFixed(1)} s: {p.reason}
                          </div>
                        ))}
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          <button
                            type="button"
                            className={btnAmber}
                            onClick={() => {
                              change((d) => {
                                const cur = d.musicSilences || [];
                                const added = silenceProposal
                                  .filter((p) => !cur.some((c) => p.fromSec < c.toSec && p.toSec > c.fromSec))
                                  .map((p) => ({
                                    id: newHookId('ms'),
                                    fromSec: p.fromSec,
                                    toSec: p.toSec,
                                    fadeSec: 1.8,
                                    dropDb: 20,
                                  }));
                                d.musicSilences = [...cur, ...added];
                              });
                              setSilenceProposal([]);
                            }}
                          >
                            Añadir junto a los míos
                          </button>
                          <button
                            type="button"
                            className={btnDark}
                            onClick={() => {
                              if ((hook.musicSilences || []).length > 0 && !window.confirm('¿Reemplazar los silencios actuales por esta propuesta?')) return;
                              change((d) => {
                                d.musicSilences = silenceProposal.map((p) => ({
                                  id: newHookId('ms'),
                                  fromSec: p.fromSec,
                                  toSec: p.toSec,
                                  fadeSec: 1.8,
                                  dropDb: 20,
                                }));
                              });
                              setSilenceProposal([]);
                            }}
                          >
                            Reemplazar los actuales
                          </button>
                          <button type="button" className={btnDark} onClick={() => setSilenceProposal([])}>
                            Descartar
                          </button>
                        </div>
                      </div>
                    )}
                    {(hook.musicSilences || []).length === 0 && (
                      <div className="text-[10px] text-slate-500">Sin silencios añadidos.</div>
                    )}
                    {(hook.musicSilences || []).map((ms) => {
                      const rep = sound?.silenceReport?.find((r) => r.id === ms.id);
                      return (
                        <div key={ms.id} className="flex flex-wrap items-end gap-2">
                          <div className="w-28">
                            <NumField
                              label="Desde"
                              suffix="s"
                              value={ms.fromSec}
                              min={0}
                              max={Math.max(0, total - 0.5)}
                              onChange={(v) =>
                                change((d) => {
                                  const row = d.musicSilences?.find((x) => x.id === ms.id);
                                  if (row) row.fromSec = v;
                                })
                              }
                            />
                          </div>
                          <div className="w-28">
                            <NumField
                              label="Hasta"
                              suffix="s"
                              value={ms.toSec}
                              min={Math.min(total, ms.fromSec + 0.5)}
                              max={Math.max(0.5, total)}
                              onChange={(v) =>
                                change((d) => {
                                  const row = d.musicSilences?.find((x) => x.id === ms.id);
                                  if (row) row.toSec = v;
                                })
                              }
                            />
                          </div>
                          <button
                            type="button"
                            className={btnRed}
                            onClick={() =>
                              change((d) => {
                                d.musicSilences = (d.musicSilences || []).filter((x) => x.id !== ms.id);
                              })
                            }
                          >
                            Quitar
                          </button>
                          {rep && (
                            <span
                              className={`text-[10px] font-semibold px-2 py-1 rounded border ${
                                rep.alreadyQuiet
                                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                                  : 'border-sky-500/40 bg-sky-500/10 text-sky-200'
                              }`}
                            >
                              {rep.alreadyQuiet ? 'La canción ya baja aquí (sin tocar)' : 'Bajado −20 dB en la mezcla'}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'pieces' && hasHook && hook && (
            <div className="flex-1 min-h-0 flex flex-col lg:overflow-hidden">
              <div className="lg:flex-1 min-h-0 flex flex-col lg:flex-row lg:overflow-hidden">
                {/* Player */}
                <div className="lg:flex-1 min-h-0 p-2 flex flex-col gap-1.5 items-center justify-start">
                  {fullView && <div className="fixed inset-0 z-[320] bg-black" />}
                  <div
                    className={fullView ? 'bg-black overflow-hidden' : 'relative w-full max-w-[860px] bg-black rounded-lg overflow-hidden border border-slate-800'}
                    style={(() => {
                      if (!fullView) return { aspectRatio: '16 / 9', containerType: 'size' } as React.CSSProperties;
                      // Held upright: the long side of the screen is the frame's width, turned 90°
                      const upright = viewport.h > viewport.w;
                      const long = upright ? viewport.h : viewport.w;
                      const short = upright ? viewport.w : viewport.h;
                      const width = Math.min(long, (short * 16) / 9);
                      return {
                        position: 'fixed',
                        zIndex: 321,
                        left: '50%',
                        top: '50%',
                        width,
                        height: (width * 9) / 16,
                        transform: `translate(-50%, -50%)${upright ? ' rotate(90deg)' : ''}`,
                        containerType: 'size',
                      } as React.CSSProperties;
                    })()}
                    onClick={() => {
                      if (fullView) (playing ? pause() : play());
                    }}
                  >
                    <HookDecks
                      decksRef={deckRefs}
                      onDeckError={(k) => {
                        // Given its scene again in a moment
                        deckPieceRef.current[k] = '';
                        deckRetryAtRef.current[k] = performance.now() + 2000;
                      }}
                    />
                    {usedClipsCount > 0 && scenesLoadedHere < usedClipsCount && (
                      <div className="absolute left-2 top-2 z-20 px-2 py-1 rounded bg-black/70 border border-amber-400/50 text-[11px] text-amber-100 pointer-events-none">
                        ⏳ Cargando las escenas para la vista previa… {scenesLoadedHere} de {usedClipsCount}
                      </div>
                    )}
                    <HookWordsOverlay hook={hook} clock={clock} doc={props.doc} />
                    {activeCaption && props.captions && (
                      // As the editor's viewer draws a subtitle, scaled from its 520 px stage to this frame
                      <div className="absolute z-10 text-center pointer-events-none" style={{ left: '3.08cqh', right: '3.08cqh', bottom: `${props.captions.css.bottomPct}%` }}>
                        <span
                          className={`${props.captions.css.bgStyle === 'word_shadow' ? 'inline' : 'inline-block'} font-extrabold whitespace-pre-line`}
                          style={{
                            fontFamily: props.captions.css.fontFamily,
                            fontSize: `${(props.captions.css.fontPx / 5.2).toFixed(3)}cqh`,
                            lineHeight: 1.5,
                            padding: props.captions.css.bgStyle === 'word_shadow' ? '0.385cqh 1.92cqh' : '0.77cqh 2.69cqh',
                            borderRadius: props.captions.css.bgStyle === 'word_shadow' ? '1.15cqh' : '1.54cqh',
                            color: props.captions.css.color,
                            textShadow: props.captions.css.textShadow,
                            backgroundColor: props.captions.css.backgroundColor,
                            boxShadow: props.captions.css.boxShadow,
                            boxDecorationBreak: 'clone',
                            WebkitBoxDecorationBreak: 'clone',
                          }}
                        >
                          {activeCaption.text}
                        </span>
                      </div>
                    )}
                    <audio ref={audioRef} preload="auto" />
                    {fullView && (
                      <div className="absolute left-0 right-0 bottom-0 z-30 flex items-center gap-2 px-2 py-1 bg-gradient-to-t from-black/80 to-transparent text-[11px]" onClick={(e) => e.stopPropagation()}>
                        <button type="button" className={btnAmber} onClick={() => (playing ? pause() : play())}>
                          {playing ? '⏸' : '▶'}
                        </button>
                        <button type="button" className={btnDark} onClick={() => seek(0)}>
                          ⏮
                        </button>
                        <span className="font-mono text-amber-200">
                          {formatHookClock(clock)} / {formatHookClock(total)}
                        </span>
                        <button type="button" className={`${btnDark} ml-auto`} onClick={exitFullView}>
                          ✕ Salir
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="w-full max-w-[860px] flex items-center gap-2 flex-wrap text-[11px]">
                    <button type="button" className={btnAmber} onClick={() => (playing ? pause() : play())}>
                      {playing ? '⏸ Pausa' : '▶ Reproducir'}
                    </button>
                    <button type="button" className={btnDark} onClick={() => seek(0)}>
                      ⏮ Inicio
                    </button>
                    <button type="button" className={btnDark} onClick={() => void enterFullView()} title="Pantalla completa en horizontal (toca la imagen para pausar)">
                      ⛶ Pantalla completa
                    </button>
                    <span className="font-mono text-amber-200">
                      {formatHookClock(clock)} / {formatHookClock(total)}
                    </span>
                    <span className="text-slate-400">
                      {soundBusy
                        ? '🔊 Actualizando el sonido…'
                        : soundError
                        ? `⚠️ ${soundError}`
                        : sound
                        ? `🔊 Mezcla de la Mac${sound.lufs !== null ? ` · ${sound.lufs} LUFS` : ''}${sound.provisionalMusic ? ' · música provisional' : ''}${
                            sound.missingVoice ? ` · ${sound.missingVoice} frase(s) sin grabar` : ''
                          }`
                        : ''}
                    </span>
                    {saving && <span className="text-slate-500">guardando…</span>}
                    <button type="button" className={`${btnDark} ml-auto`} onClick={undo} disabled={undoRef.current.length === 0}>
                      ↩️ Deshacer
                    </button>
                    <label className="flex items-center gap-1 text-slate-300 cursor-pointer" title="Escribe las frases del gancho con el estilo de los subtítulos del documental">
                      <input
                        type="checkbox"
                        checked={!hook.captionsOff && Boolean(props.captions)}
                        disabled={!props.captions}
                        onChange={(e) => change((d) => { if (e.target.checked) delete d.captionsOff; else d.captionsOff = true; })}
                      />
                      Subtítulos
                    </label>
                    <label className="flex items-center gap-1 text-slate-300 cursor-pointer" title="Pone un borde oscuro suave al logo del canal solo durante el gancho: para fondos claros, como un mural de papel">
                      <input
                        type="checkbox"
                        checked={Boolean(hook.logoEdge)}
                        onChange={(e) => change((d) => { if (e.target.checked) d.logoEdge = true; else delete d.logoEdge; })}
                      />
                      Borde del logo
                    </label>
                    <button
                      type="button"
                      className={btnDark}
                      onClick={() => void renderVideo()}
                      disabled={Boolean(busy) || Boolean(job)}
                      title="Opcional: un video del gancho para verlo a pantalla completa en el iPhone o descargarlo. El visor del editor y la exportación del documental no lo necesitan: usan las piezas."
                    >
                      🎞️ Montar video del gancho
                    </button>
                    {server?.preview?.url && (
                      // The montaged video, for the iPhone's own full-screen player (see enterFullView)
                      <video
                        ref={fullVideoRef}
                        src={hookMedia(previewUrl)}
                        preload="metadata"
                        className="fixed left-0 top-0 w-px h-px opacity-0 pointer-events-none"
                        onPlaying={(e) => fullVideoReport('playing', e.currentTarget)}
                        onPause={() => {
                          sceneLoadHoldRef.current = false;
                        }}
                        onEnded={() => {
                          sceneLoadHoldRef.current = false;
                        }}
                        onStalled={(e) => fullVideoReport('stalled', e.currentTarget)}
                        onError={(e) => {
                          sceneLoadHoldRef.current = false;
                          fullVideoReport('error', e.currentTarget);
                          notify('⚠️ El video del gancho no cargó en este dispositivo. Comprueba que la Mac está encendida.');
                        }}
                      />
                    )}
                    {server?.preview?.url && (
                      <a className={btnDark} href={hookMedia(typeof window !== 'undefined' && window.innerWidth < 1024 ? previewUrl : server.preview.url)} target="_blank" rel="noreferrer">
                        ▶ Ver video montado
                      </a>
                    )}
                  </div>
                </div>

                {/* Inspector */}
                <div className="lg:w-[340px] shrink-0 border-t lg:border-t-0 lg:border-l border-slate-800 p-2 overflow-y-auto space-y-2 max-h-[38vh] lg:max-h-none">
                  <div className="flex items-center gap-1 flex-wrap">
                    <span className="text-[10px] font-black text-amber-300 uppercase">Añadir</span>
                    <button type="button" className={btnDark} onClick={addVoice}>
                      🎙️ Frase
                    </button>
                    <button type="button" className={btnDark} onClick={addWord}>
                      🔠 Palabra
                    </button>
                    <select
                      className="bg-slate-900 border border-slate-700 rounded px-1 py-1 text-[11px] text-slate-200"
                      value=""
                      onChange={(e) => {
                        if (e.target.value) addSfx(e.target.value as HookSfxKind);
                      }}
                    >
                      <option value="">💥 Efecto…</option>
                      {HOOK_SFX_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {HOOK_SFX_LABEL[k]}
                        </option>
                      ))}
                    </select>
                  </div>
                  {!selection && <p className="text-[11px] text-slate-400">Toca una pieza de las pistas de abajo para cambiarla. Las de voz, efectos, música y palabras se arrastran.</p>}

                  {selectedVideo && (
                    <div className="space-y-2">
                      <div className="text-[11px] font-black text-slate-100">
                        {selectedVideo.type === 'black' ? '⬛ Pantalla negra' : `🎬 Escena ${selectedVideo.clip}`}
                        <span className="ml-1 font-normal text-slate-400">· plano {hook.video.findIndex((p) => p.id === selectedVideo.id) + 1} de {hook.video.length}</span>
                      </div>
                      {selectedVideo.type === 'clip' && (
                        <>
                          <p className="text-[10px] text-slate-400 leading-snug">{sceneByClip.get(selectedVideo.clip || 0)?.image || ''}</p>
                          <button type="button" className={btnDark} onClick={() => { setScenePickerFor(selectedVideo.id); setSceneFilter(''); }}>
                            🔁 Cambiar de escena
                          </button>
                        </>
                      )}
                      <div className="grid grid-cols-2 gap-2">
                        <NumField label="Duración" suffix="s" value={selectedVideo.durSec} min={0.1} max={hookPieceMaxSec(selectedVideo)} onChange={(v) => setVideoDuration(selectedVideo.id, v)} />
                        {selectedVideo.type === 'clip' && (
                          <NumField
                            label="Empieza en el segundo"
                            suffix="de la escena"
                            value={selectedVideo.fromSec || 0}
                            min={0}
                            max={60}
                            onChange={(v) => change((d) => { const p = d.video.find((x) => x.id === selectedVideo.id); if (p) p.fromSec = v; })}
                          />
                        )}
                        {selectedVideo.type === 'clip' && (
                          <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold">
                            Velocidad
                            <select
                              className={field}
                              value={String(selectedVideo.speed || 1)}
                              onChange={(e) => change((d) => { const p = d.video.find((x) => x.id === selectedVideo.id); if (p) p.speed = Number(e.target.value); })}
                            >
                              <option value="1">Normal</option>
                              <option value="0.75">Lenta (75%)</option>
                              <option value="0.5">Muy lenta (50%)</option>
                            </select>
                          </label>
                        )}
                        {selectedVideo.type === 'clip' && (
                          <NumField
                            label="Sonido propio de la escena"
                            suffix="%"
                            step={5}
                            value={Math.round((selectedVideo.volume || 0) * 100)}
                            min={0}
                            max={100}
                            onChange={(v) => change((d) => { const p = d.video.find((x) => x.id === selectedVideo.id); if (p) p.volume = v / 100; })}
                          />
                        )}
                        {selectedVideo.type === 'clip' && (
                          <NumField
                            label="Se funde con el plano anterior"
                            suffix="s"
                            step={0.1}
                            value={selectedVideo.mixInSec || 0}
                            min={0}
                            max={2}
                            onChange={(v) => change((d) => { const p = d.video.find((x) => x.id === selectedVideo.id); if (p) p.mixInSec = v; })}
                          />
                        )}
                        {selectedVideo.type === 'clip' && (
                          <button
                            type="button"
                            className={`${(selectedVideo.volume || 0) > 0.001 ? btnRed : btnDark} col-span-2`}
                            onClick={() => change((d) => { const p = d.video.find((x) => x.id === selectedVideo.id); if (p) p.volume = (p.volume || 0) > 0.001 ? 0 : 0.35; })}
                          >
                            {(selectedVideo.volume || 0) > 0.001 ? '🔇 Silenciar el sonido de esta escena' : '🔊 Devolverle su sonido (35%)'}
                          </button>
                        )}
                        <NumField label="Entra desde negro" suffix="s" value={selectedVideo.fadeInSec || 0} min={0} max={3} onChange={(v) => change((d) => { const p = d.video.find((x) => x.id === selectedVideo.id); if (p) p.fadeInSec = v; })} />
                        <NumField label="Se va a negro" suffix="s" value={selectedVideo.fadeOutSec || 0} min={0} max={3} onChange={(v) => change((d) => { const p = d.video.find((x) => x.id === selectedVideo.id); if (p) p.fadeOutSec = v; })} />
                        <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold col-span-2">
                          Tramo (decide cuánta música provisional suena)
                          <select
                            className={field}
                            value={String(selectedVideo.act || 2)}
                            onChange={(e) => change((d) => { const p = d.video.find((x) => x.id === selectedVideo.id); if (p) p.act = Number(e.target.value) as 1 | 2 | 3; })}
                          >
                            {[1, 2, 3].map((a) => (
                              <option key={a} value={a}>
                                {ACT_LABEL[a]}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                      <div className="flex items-center gap-1 flex-wrap">
                        <button type="button" className={btnDark} onClick={() => moveVideo(selectedVideo.id, -1)}>
                          ◀ Antes
                        </button>
                        <button type="button" className={btnDark} onClick={() => moveVideo(selectedVideo.id, 1)}>
                          Después ▶
                        </button>
                        <button
                          type="button"
                          className={btnDark}
                          onClick={() => insertVideoAfter(selectedVideo.id, { id: newHookId('v'), type: 'black', durSec: 0.4, act: selectedVideo.act || 2 })}
                        >
                          ➕ Negro después
                        </button>
                        <button
                          type="button"
                          className={btnDark}
                          onClick={() => {
                            const id = newHookId('v');
                            insertVideoAfter(selectedVideo.id, { id, type: 'clip', clip: selectedVideo.clip || scenes[0]?.clip || 1, fromSec: 1, durSec: 1.5, speed: 1, volume: 0, act: selectedVideo.act || 2 });
                            setSelection({ lane: 'video', id });
                            setScenePickerFor(id);
                            setSceneFilter('');
                          }}
                        >
                          ➕ Escena después
                        </button>
                        <button type="button" className={btnRed} onClick={() => { removeVideo(selectedVideo.id); setSelection(null); }}>
                          🗑 Quitar
                        </button>
                      </div>
                    </div>
                  )}

                  {selectedAudio && (
                    <div className="space-y-2">
                      <div className="text-[11px] font-black text-slate-100">
                        {selectedAudio.kind === 'voice' ? '🎙️ Frase de voz' : selectedAudio.kind === 'sfx' ? `💥 ${HOOK_SFX_LABEL[selectedAudio.sfx as HookSfxKind]}` : '🎵 Música'}
                      </div>
                      {selectedAudio.kind === 'voice' && <VoiceEditor key={selectedAudio.id} piece={selectedAudio} busy={busy === 'voice'} onSpeak={(text) => void speakLine(selectedAudio, text)} />}
                      <div className="grid grid-cols-2 gap-2">
                        <NumField
                          label={selectedAudio.kind === 'sfx' ? 'Golpea en el segundo' : 'Empieza en el segundo'}
                          value={selectedAudio.startSec}
                          step={0.05}
                          min={0}
                          max={Math.max(0, total)}
                          onChange={(v) => change((d) => { const p = d.audio.find((x) => x.id === selectedAudio.id); if (p) p.startSec = v; })}
                        />
                        <NumField
                          label="Volumen"
                          suffix="%"
                          step={5}
                          value={Math.round(selectedAudio.volume * 100)}
                          min={0}
                          max={150}
                          onChange={(v) => change((d) => { const p = d.audio.find((x) => x.id === selectedAudio.id); if (p) p.volume = v / 100; })}
                        />
                        {selectedAudio.kind === 'sfx' && (
                          <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold">
                            Efecto
                            <select
                              className={field}
                              value={selectedAudio.sfx}
                              onChange={(e) => change((d) => { const p = d.audio.find((x) => x.id === selectedAudio.id); if (p) p.sfx = e.target.value as HookSfxKind; })}
                            >
                              {HOOK_SFX_KINDS.map((k) => (
                                <option key={k} value={k}>
                                  {HOOK_SFX_LABEL[k]}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                        {selectedAudio.kind === 'sfx' && (selectedAudio.sfx === 'riser' || selectedAudio.sfx === 'braam' || selectedAudio.sfx === 'subdrop') && (
                          <NumField label="Dura" suffix="s" value={selectedAudio.sfxDurSec || 2} min={0.3} max={8} onChange={(v) => change((d) => { const p = d.audio.find((x) => x.id === selectedAudio.id); if (p) p.sfxDurSec = v; })} />
                        )}
                        {selectedAudio.kind === 'sfx' && selectedAudio.sfx === 'hit' && (
                          <label className="flex items-center gap-1.5 text-[11px] text-slate-300 col-span-2">
                            <input type="checkbox" checked={Boolean(selectedAudio.metal)} onChange={(e) => change((d) => { const p = d.audio.find((x) => x.id === selectedAudio.id); if (p) p.metal = e.target.checked; })} />
                            Con timbre de metal golpeado
                          </label>
                        )}
                        {selectedAudio.kind === 'music' && (
                          <>
                            <NumField label="Suena durante" suffix="s" value={selectedAudio.durSec || total} min={0.5} max={HOOK_MAX_SEC} onChange={(v) => change((d) => { const p = d.audio.find((x) => x.id === selectedAudio.id); if (p) p.durSec = v; })} />
                            <NumField label="Desde el segundo de la canción" value={selectedAudio.fromSec || 0} min={0} max={600} step={0.5} onChange={(v) => change((d) => { const p = d.audio.find((x) => x.id === selectedAudio.id); if (p) p.fromSec = v; })} />
                            <NumField label="Entrada suave" suffix="s" value={selectedAudio.fadeInSec || 0} min={0} max={10} onChange={(v) => change((d) => { const p = d.audio.find((x) => x.id === selectedAudio.id); if (p) p.fadeInSec = v; })} />
                            <NumField label="Salida suave" suffix="s" value={selectedAudio.fadeOutSec || 0} min={0} max={10} onChange={(v) => change((d) => { const p = d.audio.find((x) => x.id === selectedAudio.id); if (p) p.fadeOutSec = v; })} />
                          </>
                        )}
                      </div>
                      {selectedAudio.kind !== 'music' && (
                        <button type="button" className={btnRed} onClick={() => { change((d) => { d.audio = d.audio.filter((x) => x.id !== selectedAudio.id); }); setSelection(null); }}>
                          🗑 Quitar
                        </button>
                      )}
                    </div>
                  )}

                  {selectedWord && (
                    <div className="space-y-2">
                      <div className="text-[11px] font-black text-slate-100">🔠 Texto en pantalla</div>
                      <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold">
                        Dónde va
                        <select
                          className={field}
                          value={selectedWord.place === 'corner' ? 'corner' : 'middle'}
                          onChange={(e) => change((d) => { const p = d.words.find((x) => x.id === selectedWord.id); if (p) { if (e.target.value === 'corner') p.place = 'corner'; else delete p.place; } })}
                        >
                          <option value="middle">En el centro (la palabra del final)</option>
                          <option value="corner">Pequeño en la esquina (un año)</option>
                        </select>
                      </label>
                      <label className="flex flex-col gap-0.5 text-[10px] text-slate-400 font-semibold">
                        Texto
                        <input
                          className={field}
                          defaultValue={selectedWord.text}
                          key={selectedWord.id}
                          onBlur={(e) => {
                            const v = e.target.value.trim().toUpperCase();
                            if (v && v !== selectedWord.text) change((d) => { const p = d.words.find((x) => x.id === selectedWord.id); if (p) p.text = v; });
                          }}
                        />
                      </label>
                      <div className="grid grid-cols-2 gap-2">
                        <NumField label="Aparece en el segundo" value={selectedWord.startSec} step={0.05} min={0} max={Math.max(0, total)} onChange={(v) => change((d) => { const p = d.words.find((x) => x.id === selectedWord.id); if (p) p.startSec = v; })} />
                        <NumField label="Dura" suffix="s" value={selectedWord.durSec} min={0.1} max={10} onChange={(v) => change((d) => { const p = d.words.find((x) => x.id === selectedWord.id); if (p) p.durSec = v; })} />
                      </div>
                      <button type="button" className={btnRed} onClick={() => { change((d) => { d.words = d.words.filter((x) => x.id !== selectedWord.id); }); setSelection(null); }}>
                        🗑 Quitar
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Lanes */}
              <div className="shrink-0 border-t border-slate-800 bg-[#0b0907] p-2 space-y-1 overflow-x-hidden">
                <div className="flex items-stretch gap-1">
                  <div className="w-20 shrink-0 text-[10px] font-bold text-slate-500 flex items-center">⏱️ Segundos</div>
                  <div ref={lanesRef} className="relative flex-1 h-5 bg-[#090806] border border-slate-800 rounded cursor-pointer overflow-hidden" onClick={onLaneClick}>
                    {Array.from({ length: Math.floor(total) + 1 }, (_, s) => (
                      <div key={s} className="absolute top-0 bottom-0 border-l border-slate-700/70 text-[8px] text-slate-500 pl-0.5" style={{ left: s * scale }}>
                        {s % (scale < 22 ? 5 : scale < 40 ? 2 : 1) === 0 ? s : ''}
                      </div>
                    ))}
                    <div className="absolute top-0 bottom-0 w-[2px] bg-rose-500 z-20" style={{ left: clock * scale }} />
                  </div>
                </div>
                {laneRow(
                  'video',
                  44,
                  <>
                    {hook.video.map((p, i) => {
                      const sel = selection?.lane === 'video' && selection.id === p.id;
                      return (
                        <div
                          key={p.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelection({ lane: 'video', id: p.id });
                            if (!playingRef.current) seek(starts[i] + 0.001);
                          }}
                          title={p.type === 'black' ? 'Pantalla negra' : `Escena ${p.clip}: ${sceneByClip.get(p.clip || 0)?.image || ''}`}
                          style={{ left: starts[i] * scale, width: Math.max(4, p.durSec * scale - 1) }}
                          className={`absolute top-0.5 bottom-0.5 rounded border text-[9px] leading-tight overflow-hidden cursor-pointer select-none px-0.5 ${
                            p.type === 'black' ? 'bg-black border-slate-600 text-slate-500' : p.act === 1 ? 'bg-indigo-800/70 border-indigo-300 text-white' : p.act === 3 ? 'bg-amber-700/80 border-amber-300 text-white' : 'bg-violet-800/70 border-violet-300 text-white'
                          } ${sel ? 'ring-2 ring-amber-300 z-10' : ''} ${i === curIdx ? 'brightness-125' : ''}`}
                        >
                          {p.type === 'black' ? '' : `#${p.clip}`}
                          {p.type === 'clip' && (p.volume || 0) > 0.001 && Math.abs((p.speed || 1) - 1) < 0.011 ? ' 🔊' : ''}
                          <div className="text-[8px] opacity-80">{p.durSec.toFixed(1)}s</div>
                        </div>
                      );
                    })}
                    <div className="absolute top-0 bottom-0 w-[2px] bg-rose-500 z-20 pointer-events-none" style={{ left: clock * scale }} />
                  </>
                )}
                {laneRow(
                  'word',
                  22,
                  hook.words.map((w) => {
                    const sel = selection?.lane === 'word' && selection.id === w.id;
                    return (
                      <div
                        key={w.id}
                        onPointerDown={(e) => onPieceDown(e, 'word', w.id, w.startSec)}
                        onPointerMove={onPieceMove}
                        onPointerUp={onPieceUp}
                        onPointerCancel={onPieceUp}
                        onClick={(e) => e.stopPropagation()}
                        style={{ left: w.startSec * scale, width: Math.max(8, w.durSec * scale), touchAction: 'none' }}
                        className={`absolute top-0.5 bottom-0.5 rounded border bg-amber-500/70 border-amber-200 px-1 text-[9px] font-black text-slate-950 overflow-hidden cursor-grab select-none ${sel ? 'ring-2 ring-white z-10' : ''}`}
                      >
                        {w.text}
                      </div>
                    );
                  })
                )}
                {audioLane('voice', 24)}
                {audioLane('sfx', 22)}
                {audioLane('music', 20)}
              </div>
            </div>
          )}
          {tab === 'pieces' && !hasHook && <div className="flex-1 p-4 text-[12px] text-slate-400">Este documental todavía no tiene gancho. Ve a «Guion» para crearlo.</div>}
        </div>

        {/* Scene picker */}
        {pickerPiece && (
          <div className="fixed inset-0 z-[310] bg-black/70 flex items-center justify-center p-3" onClick={() => setScenePickerFor('')}>
            <div className="w-full max-w-2xl max-h-[80vh] bg-[#120f0c] border border-slate-700 rounded-xl flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
              <div className="p-2 border-b border-slate-800 flex items-center gap-2">
                <span className="text-[12px] font-black text-amber-300">Elegir escena</span>
                <input autoFocus placeholder="Número o palabra…" value={sceneFilter} onChange={(e) => setSceneFilter(e.target.value)} className={field} />
                <button type="button" className={btnDark} onClick={() => setScenePickerFor('')}>
                  ✖
                </button>
              </div>
              <div className="flex-1 overflow-y-auto divide-y divide-slate-800">
                {filteredScenes.slice(0, 300).map((s) => (
                  <button
                    key={s.clip}
                    type="button"
                    className="w-full text-left px-3 py-1.5 hover:bg-slate-800/70 text-[11px] text-slate-200 flex gap-2"
                    onClick={() => {
                      change((d) => {
                        const p = d.video.find((x) => x.id === pickerPiece.id);
                        if (p) {
                          p.type = 'clip';
                          p.clip = s.clip;
                        }
                      });
                      setScenePickerFor('');
                    }}
                  >
                    <span className="w-10 shrink-0 font-mono font-black text-amber-300">#{s.clip}</span>
                    <span className="flex-1">
                      {s.still && <span className="text-rose-300 font-bold">[imagen fija] </span>}
                      {s.image}
                      {s.voice && <span className="block text-slate-500">«{s.voice.slice(0, 110)}»</span>}
                    </span>
                  </button>
                ))}
                {filteredScenes.length === 0 && <p className="p-3 text-[11px] text-slate-400">Ninguna escena coincide.</p>}
              </div>
            </div>
          </div>
        )}
      </div>,
      document.body
      )}
    </>
  );
}

function VoiceEditor(props: { piece: HookAudioPiece; busy: boolean; onSpeak: (text: string) => void }) {
  const [text, setText] = useState<string>(props.piece.text || '');
  const changed = text.replace(/\s+/g, ' ').trim() !== String(props.piece.text || '').trim();
  return (
    <div className="space-y-1">
      <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} className={field} />
      <div className="flex items-center gap-2 flex-wrap">
        <button type="button" className={btnAmber} disabled={props.busy || (!changed && Boolean(props.piece.voiceKey))} onClick={() => props.onSpeak(text)}>
          {props.busy ? '⏳ Grabando…' : props.piece.voiceKey ? '🎙️ Grabar de nuevo con este texto' : '🎙️ Grabar la frase'}
        </button>
        {!props.piece.voiceKey && <span className="text-[10px] text-rose-300">Sin grabar: todavía no suena.</span>}
        {props.piece.voiceKey && <span className="text-[10px] text-slate-500">{(props.piece.durSec || 0).toFixed(1)} s · cada grabación usa una petición de voz</span>}
      </div>
    </div>
  );
}
