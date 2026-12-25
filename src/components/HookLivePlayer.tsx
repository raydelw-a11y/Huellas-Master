import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { getMediaBridgeSnapshot, getOrderedMediaBridgeBases, isLocalMediaRuntimeOrigin, subscribeMediaBridge, withTunnelAccessParam } from '../utils/mediaBridge';
import { ensureViralFont, measureViralTextWidth100, viralFontCssFamily } from '../utils/viralFonts';
import { VIRAL_FONTS, viralFontById } from '../utils/viralStyle';
import { docGraphicsDesignOf, docGraphicsFontById } from '../utils/docGraphicsDesign';
import { hookWordsLook } from '../utils/sharedDocDesign';
import { hookDurationSec, hookVideoStarts, isHookOwnClip, type HookBlock } from '../utils/hookBlock';

// The gancho (Opción C) played straight from its pieces, with no video made on the Mac: the scenes' small copies on
// video decks, the Mac's mix of its sound as the clock, and its words drawn on top. The editor's viewer plays it this
// way (user, 12/16/2026: «que se pueda ver sin tener que montarlo»), and so does the gancho's own work screen
// (HookBlockPanel). The export still builds the gancho from the same pieces (server.ts prependHookBlockToExport).

/** Where the Mac answers (empty = this same page) */
export function hookServerOrigin(): string {
  if (typeof window === 'undefined' || isLocalMediaRuntimeOrigin()) return '';
  const origin = String(getMediaBridgeSnapshot().activeOrigin || getOrderedMediaBridgeBases()[0] || '').replace(/\/+$/, '');
  return origin && origin !== window.location.origin ? origin : '';
}
export const hookApi = (pathname: string) => `${hookServerOrigin()}${pathname}`;
export const hookMedia = (url: string | undefined | null) => {
  const clean = String(url || '');
  if (!clean || !clean.startsWith('/')) return clean;
  return withTunnelAccessParam(`${hookServerOrigin()}${clean}`);
};

/**
 * The gancho's editor kept a change on the Mac (its pieces, a new voice line, its song): the editor's viewer and
 * timeline take the new pieces at once and the player asks for the new mix of its sound.
 */
export const HOOK_CHANGED_EVENT = 'huellas:hook-block-changed';
export function announceHookChange(docId: string, hook: HookBlock | null) {
  if (typeof window === 'undefined' || !docId) return;
  window.dispatchEvent(new CustomEvent(HOOK_CHANGED_EVENT, { detail: { docId, hook } }));
}

/** Video decks of a player: the scene on screen plus the next ones, loaded ahead (the final run changes shot every 0.4 s) */
export const HOOK_DECKS = 6;

// ---------------------------------------------------------------------------------------------------
// The gancho's scenes, each downloaded once and kept in memory (one documentary at a time): every player of the page
// plays from there, so a shot changes at once and no connection stays open while it plays
// ---------------------------------------------------------------------------------------------------
const sceneBlobs = new Map<number, string>();
const sceneLoading = new Map<number, Promise<boolean>>();
let sceneBlobsDoc = '';
const sceneListeners = new Set<() => void>();

function keepScenesOf(docId: string) {
  if (sceneBlobsDoc === docId) return;
  for (const url of sceneBlobs.values()) URL.revokeObjectURL(url);
  sceneBlobs.clear();
  sceneLoading.clear();
  sceneBlobsDoc = docId;
}
/** The address of a scene already in memory ('' = not yet) */
export function hookSceneBlobUrl(docId: string, clip: number): string {
  return sceneBlobsDoc === docId ? sceneBlobs.get(clip) || '' : '';
}
export function subscribeHookSceneBlobs(fn: () => void): () => void {
  sceneListeners.add(fn);
  return () => {
    sceneListeners.delete(fn);
  };
}
// The browser's own store for the scenes (Cache Storage): one documentary's scenes at a time, each under the
// address the Mac gave it (which carries the scene's version, so a regenerated clip is downloaded again)
const HOOK_SCENE_CACHE = 'huellas-hook-scenes-v1';
const hookSceneCacheKey = (docId: string, clip: number, url: string) =>
  `${location.origin}/__hook-scene/${encodeURIComponent(docId)}/${clip}?u=${encodeURIComponent(url)}`;
async function readCachedHookScene(docId: string, clip: number, url: string): Promise<Blob | null> {
  try {
    if (typeof caches === 'undefined' || !/[?&]v=/.test(url)) return null;
    const cache = await caches.open(HOOK_SCENE_CACHE);
    const hit = await cache.match(hookSceneCacheKey(docId, clip, url));
    return hit ? await hit.blob() : null;
  } catch {
    return null;
  }
}
async function storeCachedHookScene(docId: string, clip: number, url: string, blob: Blob): Promise<void> {
  try {
    if (typeof caches === 'undefined' || !/[?&]v=/.test(url)) return;
    const cache = await caches.open(HOOK_SCENE_CACHE);
    const key = hookSceneCacheKey(docId, clip, url);
    // Other documentaries' scenes and older versions of this one go
    const prefixThis = `${location.origin}/__hook-scene/${encodeURIComponent(docId)}/`;
    const prefixClip = `${prefixThis}${clip}?`;
    for (const req of await cache.keys()) {
      if (!req.url.startsWith(prefixThis) || (req.url.startsWith(prefixClip) && req.url !== key)) await cache.delete(req);
    }
    await cache.put(key, new Response(blob, { headers: { 'Content-Type': blob.type || 'video/mp4' } }));
  } catch {}
}

/** Downloads a scene's small copy (true once it is in memory; false while the Mac is still making it, or on failure) */
export function loadHookSceneBlob(docId: string, clip: number, url: string): Promise<boolean> {
  keepScenesOf(docId);
  if (sceneBlobs.has(clip)) return Promise.resolve(true);
  const running = sceneLoading.get(clip);
  if (running) return running;
  const job = (async () => {
    try {
      // Kept in the browser between visits (the page reloads on every publish): read from there when this same
      // version of the scene is already in it
      let blob = await readCachedHookScene(docId, clip, url);
      if (!blob) {
        const resp = await fetch(hookMedia(url));
        // 503: the Mac is still making its small copy
        if (!resp.ok) return false;
        blob = await resp.blob();
        void storeCachedHookScene(docId, clip, url, blob);
      }
      if (sceneBlobsDoc !== docId) return false;
      sceneBlobs.set(clip, URL.createObjectURL(blob));
      for (const fn of sceneListeners) {
        try {
          fn();
        } catch {}
      }
      return true;
    } catch {
      return false;
    } finally {
      sceneLoading.delete(clip);
    }
  })();
  sceneLoading.set(clip, job);
  return job;
}

/** The scenes (clip numbers) a gancho shows, in a stable key */
export function hookUsedClipsKey(hook: HookBlock | null | undefined): string {
  return hook ? Array.from(new Set(hook.video.filter((p) => p.type === 'clip' && p.clip).map((p) => p.clip as number))).join(',') : '';
}

// ---------------------------------------------------------------------------------------------------
// Picture: which deck holds which shot, and where it plays
// ---------------------------------------------------------------------------------------------------
export function hookPieceIndexAt(hook: HookBlock | null | undefined, t: number): number {
  if (!hook) return -1;
  const st = hookVideoStarts(hook.video);
  for (let i = hook.video.length - 1; i >= 0; i--) if (t >= st[i] - 0.0005) return i;
  return -1;
}

export function syncHookDecks(o: {
  hook: HookBlock | null;
  t: number;
  playing: boolean;
  decks: Array<HTMLVideoElement | null>;
  /** Per deck: the piece it was last given */
  deckPiece: string[];
  /** Per deck: when a deck whose scene failed may be given it again */
  deckRetryAt: number[];
  srcOf: (clip: number) => string;
}) {
  const h = o.hook;
  if (!h) return;
  const t = o.t;
  const isPlaying = o.playing;
  const st = hookVideoStarts(h.video);
  const cur = hookPieceIndexAt(h, t);
  // Each scene piece always uses the same deck (its order among the scene pieces, modulo the decks), so the
  // ones that follow are loading in the other decks while this one plays
  const clipPieces: number[] = [];
  h.video.forEach((p, i) => {
    if (p.type === 'clip' && p.clip) clipPieces.push(i);
  });
  const firstOrd = clipPieces.findIndex((i) => i >= Math.max(0, cur));
  const wanted = new Map<number, number>(); // deck -> index of the piece it holds
  // A dissolve: while this shot comes in, the one before keeps running underneath in its own deck
  const curPiece = cur >= 0 ? h.video[cur] : undefined;
  const mixSec = curPiece && curPiece.type === 'clip' && cur > 0 && h.video[cur - 1].type === 'clip' ? Math.min(curPiece.durSec, Number(curPiece.mixInSec) || 0) : 0;
  const under = mixSec > 0.03 && t - st[cur] < mixSec ? cur - 1 : -1;
  if (firstOrd >= 0) {
    // One deck less ahead, so the deck of the shot before is never taken while it may still be needed
    for (let k = 0; k < HOOK_DECKS - 1 && firstOrd + k < clipPieces.length; k++) {
      wanted.set((firstOrd + k) % HOOK_DECKS, clipPieces[firstOrd + k]);
    }
    if (under >= 0 && firstOrd > 0 && clipPieces[firstOrd - 1] === under) wanted.set((firstOrd - 1) % HOOK_DECKS, under);
  }
  const now = performance.now();
  for (let deckNo = 0; deckNo < HOOK_DECKS; deckNo++) {
    const el = o.decks[deckNo];
    if (!el) continue;
    const idx = wanted.get(deckNo);
    const piece = idx !== undefined ? h.video[idx] : undefined;
    if (!piece || idx === undefined) {
      el.style.opacity = '0';
      if (!el.paused) el.pause();
      continue;
    }
    const src = o.srcOf(piece.clip as number);
    const key = `${piece.id}|${piece.clip}`;
    if (!src) {
      // Not downloaded yet: black until it is
      el.style.opacity = '0';
      if (!el.paused) el.pause();
      continue;
    }
    if (o.deckPiece[deckNo] !== key && now >= o.deckRetryAt[deckNo]) {
      o.deckPiece[deckNo] = key;
      if (el.getAttribute('data-src') !== src || el.error) {
        el.setAttribute('data-src', src);
        el.src = src;
        // (a video of the gancho's own is shown whole, as the export frames it in a vertical video)
        el.style.objectFit = isHookOwnClip(piece.clip) ? 'contain' : '';
      }
      try {
        el.currentTime = Math.max(0, Number(piece.fromSec) || 0);
      } catch {}
    }
    const speed = Number(piece.speed) || 1;
    if (idx === cur) {
      const local = (Number(piece.fromSec) || 0) + Math.max(0, t - st[idx]) * speed;
      el.playbackRate = speed;
      if (Math.abs(el.currentTime - local) > (isPlaying ? 0.18 : 0.04)) {
        try {
          el.currentTime = local;
        } catch {}
      }
      if (isPlaying && el.paused) void el.play().catch(() => {});
      if (!isPlaying && !el.paused) el.pause();
      // Fades to and from black are the piece's own
      const into = t - st[idx];
      const left = st[idx] + piece.durSec - t;
      let op = 1;
      if (under >= 0) op = Math.max(0, Math.min(1, into / mixSec));
      else if ((piece.fadeInSec || 0) > 0.02 && into < (piece.fadeInSec || 0)) op = Math.max(0, into / (piece.fadeInSec || 1));
      if ((piece.fadeOutSec || 0) > 0.02 && left < (piece.fadeOutSec || 0)) op = Math.min(op, Math.max(0, left / (piece.fadeOutSec || 1)));
      el.style.opacity = String(op);
      el.style.zIndex = '2';
    } else if (idx === under) {
      // Still on screen under the shot that is coming in, running on past its own end
      const local = (Number(piece.fromSec) || 0) + Math.max(0, t - st[idx]) * speed;
      el.playbackRate = speed;
      if (Math.abs(el.currentTime - local) > (isPlaying ? 0.25 : 0.04)) {
        try {
          el.currentTime = local;
        } catch {}
      }
      if (isPlaying && el.paused) void el.play().catch(() => {});
      if (!isPlaying && !el.paused) el.pause();
      el.style.opacity = '1';
      el.style.zIndex = '1';
    } else {
      if (!el.paused) el.pause();
      el.style.opacity = '0';
      el.style.zIndex = '1';
    }
  }
}

/** The video decks of a player (their elements go in the refs given) */
export function HookDecks(props: { decksRef: React.MutableRefObject<Array<HTMLVideoElement | null>>; onDeckError: (k: number) => void }) {
  return (
    <>
      {Array.from({ length: HOOK_DECKS }, (_, k) => (
        <video
          key={k}
          ref={(el) => {
            props.decksRef.current[k] = el;
          }}
          muted
          playsInline
          preload="auto"
          onError={() => props.onDeckError(k)}
          className="absolute inset-0 w-full h-full object-cover"
          style={{ opacity: 0 }}
        />
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// Words on screen: as in the export, they fade in and out; the word sits in the middle on one line (60% of the frame
// at most) and a corner label goes small at the top right. Sizes in container units: the parent sets
// `containerType: 'size'`.
// ---------------------------------------------------------------------------------------------------
export function HookWordsOverlay(props: { hook: HookBlock | null; clock: number; doc: any }) {
  const { hook, clock } = props;
  // One design per documentary: the words take its poster letters and colours (as the export)
  const wordsLook = useMemo(() => hookWordsLook(docGraphicsDesignOf(props.doc || null)), [props.doc]);
  const wordFontId = wordsLook && VIRAL_FONTS.some((f) => f.id === wordsLook.posterFont) ? wordsLook.posterFont : 'league_gothic';
  const wordFont = useMemo(() => viralFontById(wordFontId), [wordFontId]);
  // Same capital height as League Gothic (the export sizes the words the same way)
  const wordCapScale = useMemo(() => {
    const lg = docGraphicsFontById('league_gothic');
    const f = docGraphicsFontById(wordFontId);
    return lg && f ? lg.capEm / f.capEm : 1;
  }, [wordFontId]);
  const [, setFontTick] = useState<number>(0);
  useEffect(() => {
    if (wordFont) ensureViralFont(wordFont, () => setFontTick((t) => t + 1));
  }, [wordFont]);
  const activeWords = hook ? hook.words.filter((w) => clock >= w.startSec && clock < w.startSec + w.durSec) : [];
  return (
    <>
      {activeWords.map((w) => {
        const into = clock - w.startSec;
        const left = w.startSec + w.durSec - clock;
        const corner = w.place === 'corner';
        const fadeIn = Math.min(corner ? 0.5 : 0.7, w.durSec / 3);
        const fadeOut = Math.min(corner ? 0.5 : 0.9, w.durSec / 3);
        const opacity = Math.max(0, Math.min(1, into / Math.max(0.05, fadeIn), left / Math.max(0.05, fadeOut)));
        const family = wordFont ? viralFontCssFamily(wordFont) : 'Impact, sans-serif';
        if (corner) {
          return (
            <div key={w.id} className="absolute z-10 pointer-events-none" style={{ right: '4.5cqw', top: '5cqh', opacity }}>
              <span style={{ fontFamily: family, fontSize: `${(7.5 * wordCapScale).toFixed(2)}cqh`, letterSpacing: '0.14em', lineHeight: 1, whiteSpace: 'nowrap', color: wordsLook?.yearHex || '#faf8f4', textShadow: '0 0.04em 0.14em rgba(0,0,0,0.85)' }}>
                {w.text}
              </span>
            </div>
          );
        }
        const width100 = Math.max(40, wordFont ? measureViralTextWidth100(wordFont, w.text, 10) : w.text.length * 30);
        return (
          <div key={w.id} className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none" style={{ opacity }}>
            <span
              style={{
                fontFamily: family,
                fontSize: `min(${(15 * wordCapScale).toFixed(2)}cqh, ${(6000 / width100).toFixed(2)}cqw)`,
                letterSpacing: '0.1em',
                lineHeight: 1,
                whiteSpace: 'nowrap',
                color: wordsLook?.wordHex || '#faf8f4',
                textShadow: '0 0.04em 0.12em rgba(0,0,0,0.85), 0 0 0.02em #101010',
              }}
            >
              {w.text}
            </span>
          </div>
        );
      })}
    </>
  );
}

// ---------------------------------------------------------------------------------------------------
// The player the editor's viewer uses
// ---------------------------------------------------------------------------------------------------

/** What the editor drives (the same calls it made on the montage's <video>) */
export interface HookLiveHandle {
  play(): Promise<void>;
  pause(): void;
  seek(t: number): void;
  readonly currentTime: number;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly duration: number;
  readonly isConnected: boolean;
}

type HookSceneLink = { clip: number; url: string };

export const HookLivePlayer = forwardRef<
  HookLiveHandle,
  {
    docId: string;
    hook: HookBlock;
    doc: any;
    /** Downloads its scenes and asks the Mac for its sound (false until the gancho is first shown) */
    active: boolean;
    /** On screen (a hidden player only keeps its place) */
    visible: boolean;
    onPlay?: () => void;
    onPause?: () => void;
    onEnded?: () => void;
    /** Each new second of the gancho while it plays, and after a jump */
    onTime?: (t: number) => void;
    className?: string;
    style?: React.CSSProperties;
    children?: React.ReactNode;
  }
>(function HookLivePlayer(props, ref) {
  const { docId, hook, active, visible } = props;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const decksRef = useRef<Array<HTMLVideoElement | null>>(Array.from({ length: HOOK_DECKS }, () => null));
  const deckPieceRef = useRef<string[]>(Array.from({ length: HOOK_DECKS }, () => ''));
  const deckRetryAtRef = useRef<number[]>(Array.from({ length: HOOK_DECKS }, () => 0));
  const hookRef = useRef<HookBlock>(hook);
  hookRef.current = hook;
  const cbRef = useRef(props);
  cbRef.current = props;
  const total = useMemo(() => hookDurationSec(hook), [hook]);
  const totalRef = useRef(total);
  totalRef.current = total;

  const clockRef = useRef<number>(0);
  const [clock, setClock] = useState<number>(0);
  /** The user wants it playing (it may still be waiting for its scenes or its sound) */
  const wantRef = useRef<boolean>(false);
  /** Its clock is running */
  const runningRef = useRef<boolean>(false);
  const endedRef = useRef<boolean>(false);
  const wallRef = useRef<{ at: number; from: number }>({ at: 0, from: 0 });
  const rafRef = useRef<number | null>(null);
  const [want, setWant] = useState<boolean>(false);
  /** The browser would not start the sound without a tap (iPhone): a button asks for it */
  const [needsTap, setNeedsTap] = useState<boolean>(false);

  // ---- Its scenes ----
  const [scenes, setScenes] = useState<HookSceneLink[] | null>(null);
  const [macDown, setMacDown] = useState<boolean>(false);
  const [, setSceneTick] = useState<number>(0);
  useEffect(() => subscribeHookSceneBlobs(() => setSceneTick((n) => n + 1)), []);
  useEffect(() => {
    setScenes(null);
  }, [docId]);
  const usedKey = hookUsedClipsKey(hook);
  // The list of scenes (where each small copy is), read again when the gancho uses a scene it did not know
  const scenesKnowAll = Boolean(scenes) && usedKey.split(',').filter(Boolean).every((n) => scenes!.some((s) => s.clip === Number(n)));
  useEffect(() => {
    if (!active || !docId || scenesKnowAll) return;
    let stopped = false;
    const read = async () => {
      if (!isLocalMediaRuntimeOrigin() && !hookServerOrigin()) return;
      try {
        const resp = await fetch(hookApi(`/api/hook-block?docId=${encodeURIComponent(docId)}&scenes=1`), { cache: 'no-store' });
        const data = await resp.json().catch(() => null);
        if (stopped) return;
        if (!resp.ok || !data?.ok) throw new Error('sin respuesta');
        setMacDown(false);
        setScenes(Array.isArray(data.scenes) ? data.scenes.map((s: any) => ({ clip: Number(s.clip), url: String(s.url) })) : []);
      } catch {
        if (!stopped) setMacDown(true);
      }
    };
    void read();
    const timer = window.setInterval(() => void read(), 8000);
    const unsubscribe = subscribeMediaBridge(() => void read());
    return () => {
      stopped = true;
      window.clearInterval(timer);
      unsubscribe();
    };
  }, [active, docId, scenesKnowAll]);
  // Downloaded one after another (a scene the Mac is still making is asked again a moment later)
  useEffect(() => {
    if (!active || !usedKey || !scenes) return;
    let stopped = false;
    const wanted = usedKey.split(',').map((n) => Number(n));
    const urlOf = new Map(scenes.map((s) => [s.clip, s.url]));
    void (async () => {
      for (let round = 0; round < 90 && !stopped; round++) {
        let missing = 0;
        for (const clip of wanted) {
          if (stopped) return;
          const url = urlOf.get(clip);
          if (!url || hookSceneBlobUrl(docId, clip)) continue;
          if (!(await loadHookSceneBlob(docId, clip, url))) missing += 1;
        }
        if (missing === 0) return;
        await new Promise((r) => window.setTimeout(r, 2000));
      }
    })();
    return () => {
      stopped = true;
    };
  }, [active, usedKey, scenes, docId]);
  const knownClips = usedKey
    .split(',')
    .filter(Boolean)
    .map((n) => Number(n))
    .filter((n) => !scenes || scenes.some((s) => s.clip === n));
  const loadedCount = knownClips.filter((n) => Boolean(hookSceneBlobUrl(docId, n))).length;
  const scenesReady = Boolean(scenes) && loadedCount >= knownClips.length;

  // ---- Its sound: the Mac's mix (the same the export carries), asked again whenever the pieces change ----
  const [sound, setSound] = useState<{ url: string; key: string } | null>(null);
  const [soundBusy, setSoundBusy] = useState<boolean>(false);
  const [soundError, setSoundError] = useState<string>('');
  // (a change that leaves the pieces as they were, a new song, also asks for the mix again)
  const [changeRev, setChangeRev] = useState<number>(0);
  useEffect(() => {
    const onChange = (e: Event) => {
      if ((e as CustomEvent)?.detail?.docId === docId) setChangeRev((n) => n + 1);
    };
    window.addEventListener(HOOK_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(HOOK_CHANGED_EVENT, onChange);
  }, [docId]);
  const soundKey = useMemo(
    () =>
      JSON.stringify([
        hook.video.map((p) => [p.type, p.clip, p.fromSec, p.durSec, p.speed, p.volume, p.fadeInSec, p.fadeOutSec, p.act, p.mixInSec || 0]),
        hook.audio,
        hook.updatedAt,
        changeRev,
      ]),
    [hook, changeRev]
  );
  useEffect(() => {
    setSound(null);
    setSoundError('');
  }, [docId]);
  useEffect(() => {
    if (!active || !docId) return;
    let stopped = false;
    let retry: number | null = null;
    const ask = async (attempt: number) => {
      if (!isLocalMediaRuntimeOrigin() && !hookServerOrigin()) {
        retry = window.setTimeout(() => void ask(attempt), 3000);
        return;
      }
      setSoundBusy(true);
      try {
        const resp = await fetch(hookApi('/api/hook-block/sound'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ docId }),
        });
        const data = await resp.json().catch(() => null);
        if (stopped) return;
        if (!resp.ok || !data?.ok || !data.url) throw new Error(data?.error || 'La Mac no pudo mezclar el sonido.');
        setSound({ url: String(data.url), key: soundKey });
        setSoundError('');
        setSoundBusy(false);
      } catch (e: any) {
        if (stopped) return;
        setSoundBusy(false);
        if (attempt < 3) retry = window.setTimeout(() => void ask(attempt + 1), 4000);
        else setSoundError(String(e?.message || e));
      }
    };
    // (a moment after the last change: the gancho's editor saves a little after each change)
    retry = window.setTimeout(() => void ask(0), 700);
    return () => {
      stopped = true;
      if (retry) window.clearTimeout(retry);
    };
  }, [active, docId, soundKey]);
  const soundFresh = Boolean(sound) && sound!.key === soundKey;
  // The sound is there (or failed for good: then it plays without it)
  const soundReady = soundFresh || Boolean(soundError);
  const ready = scenesReady && soundReady;
  const readyRef = useRef(ready);
  readyRef.current = ready;

  // The sound at the Mac's address in use NOW. That address changes while the page stays open (a new tunnel each
  // time the server restarts): the scenes, kept in the browser, went on playing while the sound still pointed at
  // the old address and the gancho was seen but not heard until the page was reloaded (12/18/2026).
  const soundUrlRef = useRef<string>('');
  soundUrlRef.current = sound?.url || '';
  /** Points the audio at the current address of the mix; true when it had to change (it then loads again). */
  const applySoundSrc = useCallback((force = false): boolean => {
    const a = audioRef.current;
    const url = soundUrlRef.current;
    if (!a || !url) return false;
    const src = hookMedia(url);
    if (!force && a.getAttribute('data-src') === src) return false;
    a.setAttribute('data-src', src);
    a.src = src;
    a.load();
    // A new mix (or a new address): the player keeps its place
    const onReady = () => {
      try {
        a.currentTime = clockRef.current;
      } catch {}
      if (runningRef.current) void a.play().catch(() => {});
    };
    a.addEventListener('loadedmetadata', onReady, { once: true });
    return true;
  }, []);
  useEffect(() => {
    applySoundSrc();
  }, [sound?.url, applySoundSrc]);
  // The sound would not load (the address it had is gone, or the Mac did not answer): it is asked again at the
  // address in use now, a few times
  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    let tries = 0;
    let timer: number | null = null;
    const onError = () => {
      if (!a.getAttribute('data-src') || timer !== null || tries >= 4) return;
      tries += 1;
      timer = window.setTimeout(() => {
        timer = null;
        applySoundSrc(true);
      }, 1500 * tries);
    };
    const onLoaded = () => {
      tries = 0;
    };
    a.addEventListener('error', onError);
    a.addEventListener('loadeddata', onLoaded);
    return () => {
      a.removeEventListener('error', onError);
      a.removeEventListener('loadeddata', onLoaded);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [applySoundSrc]);

  const sync = useCallback((t: number, playing: boolean) => {
    syncHookDecks({
      hook: hookRef.current,
      t,
      playing,
      decks: decksRef.current,
      deckPiece: deckPieceRef.current,
      deckRetryAt: deckRetryAtRef.current,
      srcOf: (clip) => hookSceneBlobUrl(docId, clip),
    });
  }, [docId]);

  const readClock = (): number => {
    const a = audioRef.current;
    if (a && a.src && !a.paused && a.readyState >= 2) return a.currentTime;
    if (runningRef.current) return wallRef.current.from + (performance.now() - wallRef.current.at) / 1000;
    return clockRef.current;
  };

  const stopClock = () => {
    runningRef.current = false;
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    audioRef.current?.pause();
    for (const el of decksRef.current) if (el && !el.paused) el.pause();
  };

  const tick = () => {
    rafRef.current = null;
    if (!runningRef.current) return;
    const max = totalRef.current;
    const t = readClock();
    if (t >= max - 0.02) {
      clockRef.current = max;
      setClock(max);
      stopClock();
      wantRef.current = false;
      setWant(false);
      endedRef.current = true;
      cbRef.current.onTime?.(max);
      cbRef.current.onEnded?.();
      return;
    }
    clockRef.current = t;
    setClock(t);
    sync(t, true);
    cbRef.current.onTime?.(t);
    rafRef.current = requestAnimationFrame(tick);
  };
  const tickRef = useRef(tick);
  tickRef.current = tick;

  /** Starts the clock once everything it needs is there */
  const startIfReady = () => {
    if (!wantRef.current || runningRef.current || !readyRef.current) return;
    runningRef.current = true;
    wallRef.current = { at: performance.now(), from: clockRef.current };
    // (the Mac's address may have changed since the sound was loaded)
    applySoundSrc();
    const a = audioRef.current;
    if (a && a.src) {
      try {
        a.currentTime = clockRef.current;
      } catch {}
      void a.play().catch((err: any) => {
        if (String(err?.name || '') !== 'NotAllowedError') return;
        // The phone wants a tap before any sound: the picture waits with it
        stopClock();
        wantRef.current = false;
        setWant(false);
        setNeedsTap(true);
        cbRef.current.onPause?.();
      });
    }
    sync(clockRef.current, true);
    if (!rafRef.current) rafRef.current = requestAnimationFrame(() => tickRef.current());
  };
  const startIfReadyRef = useRef(startIfReady);
  startIfReadyRef.current = startIfReady;
  useEffect(() => {
    if (ready) startIfReadyRef.current();
  }, [ready]);

  const seek = useCallback(
    (t: number) => {
      const max = totalRef.current;
      const next = Math.max(0, Math.min(Math.max(0, max - 0.01), Number(t) || 0));
      clockRef.current = next;
      endedRef.current = false;
      wallRef.current = { at: performance.now(), from: next };
      const a = audioRef.current;
      if (a && a.src) {
        try {
          a.currentTime = next;
        } catch {}
      }
      setClock(next);
      sync(next, runningRef.current);
      cbRef.current.onTime?.(next);
    },
    [sync]
  );

  const play = useCallback(async () => {
    const max = totalRef.current;
    if (!(max > 0)) return;
    setNeedsTap(false);
    if (endedRef.current || clockRef.current >= max - 0.05) seek(0);
    endedRef.current = false;
    if (!wantRef.current) {
      wantRef.current = true;
      setWant(true);
      cbRef.current.onPlay?.();
    }
    // Inside the tap that asked for it: the phone lets this sound play from now on, even if it waits for its scenes
    applySoundSrc();
    const a = audioRef.current;
    if (a && a.src && !readyRef.current) {
      a.muted = true;
      try {
        await a.play();
        if (!runningRef.current) a.pause();
      } catch {}
      a.muted = false;
    }
    startIfReadyRef.current();
  }, [seek, applySoundSrc]);

  const pause = useCallback(() => {
    const was = wantRef.current;
    wantRef.current = false;
    setWant(false);
    stopClock();
    sync(clockRef.current, false);
    if (was) cbRef.current.onPause?.();
  }, [sync]);

  useImperativeHandle(
    ref,
    () => ({
      play,
      pause,
      seek,
      get currentTime() {
        return clockRef.current;
      },
      get paused() {
        return !wantRef.current;
      },
      get ended() {
        return endedRef.current;
      },
      get duration() {
        return totalRef.current;
      },
      get isConnected() {
        return Boolean(rootRef.current?.isConnected);
      },
    }),
    [play, pause, seek]
  );

  // The picture follows the pieces when they change, a scene arrives or the player comes on screen
  useEffect(() => {
    deckPieceRef.current = Array.from({ length: HOOK_DECKS }, () => '');
    deckRetryAtRef.current = Array.from({ length: HOOK_DECKS }, () => 0);
    if (clockRef.current > totalRef.current) clockRef.current = Math.max(0, totalRef.current - 0.01);
    sync(clockRef.current, runningRef.current);
  }, [hook, loadedCount, visible, sync]);

  // Off screen it stops; another documentary starts from zero
  useEffect(() => {
    if (!visible && wantRef.current) pause();
  }, [visible, pause]);
  useEffect(() => {
    stopClock();
    wantRef.current = false;
    setWant(false);
    endedRef.current = false;
    clockRef.current = 0;
    setClock(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId]);
  useEffect(
    () => () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    },
    []
  );

  const waiting = want && !ready;
  // Scenes the gancho uses that are not on this Mac (only in iCloud, or gone): black, here and in the export
  const missingClips = scenes
    ? usedKey
        .split(',')
        .filter(Boolean)
        .map((n) => Number(n))
        .filter((n) => !scenes.some((s) => s.clip === n))
    : [];
  const note = !visible
    ? ''
    : macDown && !scenes
    ? '⚠️ La Mac no responde: el gancho se ve con la Mac encendida.'
    : (waiting || active) && !scenesReady
    ? `⏳ Cargando las escenas del gancho… ${loadedCount} de ${knownClips.length}`
    : soundError
    ? `⚠️ Sin sonido: ${soundError}`
    : (waiting || active) && (soundBusy || !soundFresh)
    ? '⏳ La Mac está mezclando el sonido del gancho…'
    : missingClips.length > 0
    ? `⚠️ ${missingClips.length === 1 ? 'La escena' : 'Las escenas'} ${missingClips.join(', ')} del gancho no ${
        missingClips.length === 1 ? 'está' : 'están'
      } en esta Mac (solo en iCloud): sale${missingClips.length === 1 ? '' : 'n'} en negro hasta descargar${
        missingClips.length === 1 ? 'la' : 'las'
      }, también en la exportación.`
    : '';
  return (
    <div
      ref={rootRef}
      className={props.className || 'absolute inset-0 bg-black overflow-hidden'}
      // (its own stacking: its decks and words stay under what the editor draws over it, the logo and the subtitles)
      style={{ containerType: 'size', isolation: 'isolate', ...(props.style || {}), ...(visible ? {} : { display: 'none' }) } as React.CSSProperties}
    >
      <HookDecks
        decksRef={decksRef}
        onDeckError={(k) => {
          // Given its scene again in a moment
          deckPieceRef.current[k] = '';
          deckRetryAtRef.current[k] = performance.now() + 2000;
        }}
      />
      <HookWordsOverlay hook={hook} clock={clock} doc={props.doc} />
      <audio ref={audioRef} preload="auto" />
      {props.children}
      {note && (
        <div className="absolute left-2 bottom-2 z-30 px-2 py-1 rounded bg-black/75 border border-amber-400/50 text-[11px] text-amber-100 pointer-events-none max-w-[80%]">
          {note}
        </div>
      )}
      {visible && needsTap && (
        <button
          type="button"
          onClick={() => void play()}
          className="absolute inset-0 z-40 flex items-center justify-center bg-black/40 cursor-pointer"
        >
          <span className="px-4 py-2 rounded-lg bg-amber-500 text-slate-950 font-black text-sm">▶ Tocar para reproducir el gancho</span>
        </button>
      )}
    </div>
  );
});
