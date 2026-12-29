import { VIRAL_LANG_FLAG, VIRAL_LANG_LABEL, VIRAL_LANGS, VIRAL_TAP_HERE_TEXTS_EN, viralLangOf, type ViralLang } from '../utils/viralLang';
import React, { useEffect, useRef, useState } from 'react';
import type { ViralFaceBox } from '../utils/viralTitle';
import { ViralCoverPicker } from './ViralCoverPicker';
import { ViralDownloadedBadge, ViralPublishedNetworkPicker } from './ViralSocialBadges';
import { normalizePublishedNetworks, type ViralSocialNetwork } from '../utils/viralPublishNetworks';
import type { ViralDocStyle } from '../utils/viralStyle';
import { isHuellasExtensionDetected } from '../utils/webStudioBridge';
import type { MusicEngine } from '../types';
import { DEFAULT_MUSIC_ENGINE, musicEngineName } from '../utils/musicEngine';
import { requestTrailerSong, trailerSongStyles, trailerSongTitle } from '../utils/trailerSong';
import { OwnScenesRun, ShortChecks, sceneIcon, type OwnScenesState, type ShortChecksState } from './OwnScenesRun';
import { MusicEnginePicker } from './MusicEnginePicker';
import { parseTrailerTime, trailerTimesProblem } from '../utils/trailerTime';
import {
  evictDeadMediaBridgeOrigin,
  getMediaBridgeSnapshot,
  isLocalMediaRuntimeOrigin,
  refreshLiveMacMediaTunnelUrl,
} from '../utils/mediaBridge';

/**
 * The documentary's trailer, inside Viral Clips (section «Tráileres»). Nothing is spent before the script is read:
 *   1. Gemini writes the script (hook, lines with their scenes, black cards, burst, title, song order) and it
 *      is shown here to review and edit.
 *   2. «Vista previa» runs the rest in order (the song through the extension, the voice and the montage)
 *      and the trailer plays here, NOT saved yet; language, captions and cover are chosen around it.
 *   3. «Guardar el tráiler», as «Guardar Clip» in Viral Clips: renders whatever changed since the preview (nothing,
 *      when it is up to date) and puts it in the documentary's 07_Viral_Clips (its voice in 02_Audio). (12/10/2026)
 * Everything lives on the Mac: this panel only reads and asks, so it shows the same on the iPhone.
 */

interface TrailerLine {
  text: string;
  display?: string;
  clips: number[];
  /** «Línea del tiempo»: the year shown big when the line comes in ("HOY" on the question) */
  year?: string;
  /** Where the date comes from when the narration does not name it, and that the user has checked it */
  dateSource?: string;
  dateOk?: string;
  /** The same line in English (the trailer can be mounted in either language) */
  en?: { text: string; display?: string };
}
/**
 * The two kinds of trailer: 'epic' (black cards, burst, question) and 'timeline' (the story told by its dates,
 * a counter that runs to the key year and freezes, the climax and «HOY»). Documentaries take turns.
 */
type TrailerTemplate = 'epic' | 'timeline' | 'pov' | 'mystery';
/**
 * Each documentary has two trailers at once: 1 starts «Épico»; 2 starts «Línea del tiempo» when the narration
 * has the dates for it, else a second «Épico» told differently (another title, hook, scenes and song).
 */
// (12/18/2026) Trailer 3 is always «Tú estás ahí» (its own first-person scenes) and trailer 4 «El misterio»
// (12/28/2026) and trailer 5 «Línea del tiempo», apart from the second «Épico» some documentaries have in 2
export type TrailerSlot = 1 | 2 | 3 | 4 | 5;
/** What a trailer is called by: «Línea del tiempo» is the second one of a documentary, and the one some had there, the one from before */
export const trailerNumber = (slot: number): string => (slot === 5 ? '2' : slot === 2 ? '2 anterior' : String(slot));
const TEMPLATE_NAME: Record<TrailerTemplate, string> = { epic: 'Épico', timeline: 'Línea del tiempo', pov: 'Tú estás ahí', mystery: 'El misterio' };
/** The template a trailer always is ('' for 1 and 2, which can be either «Épico» or «Línea del tiempo») */
const fixedTemplateOf = (slot: TrailerSlot): TrailerTemplate | '' => (slot === 3 ? 'pov' : slot === 4 ? 'mystery' : slot === 5 ? 'timeline' : '');
interface TrailerPovShot {
  n: number;
  image: string;
  motion: string;
}
/** One scene made for the trailer itself (12/28/2026) */
interface TrailerOwnShot {
  n: number;
  image: string;
  motion: string;
  hasPeople: boolean;
  /** Its order was changed then, after its file was made */
  editedAt?: number;
  /** The one there still serves, although its order was changed */
  sceneOk?: boolean;
}
interface TrailerRecipe {
  /** When Gemini wrote it (0 or nothing: a script of before 12/28/2026) */
  originalAt?: number;
  template?: TrailerTemplate;
  /** The trailer's own scenes: the numbers of its lines and lists are theirs (none: a script from before) */
  shots?: TrailerOwnShot[];
  /** «Tú estás ahí»: the person whose eyes the camera is, and the trailer's own shots */
  pov?: { person: string; personEn?: string; sheet: string; refPrompt: string; place?: string; year?: string; shots: TrailerPovShot[] };
  title: string;
  /** The end card's title in English */
  titleEn?: string;
  lines: TrailerLine[];
  cards: Array<{ afterLine: number; text: string; textEn?: string }>;
  burst: number[];
  /** «Línea del tiempo»: scenes of the run of years before the climax */
  rush?: number[];
  hero: number[];
  bpm?: number;
  notice?: string;
  musicPrompt?: string;
}
interface TrailerInfo {
  trailer: any | null;
  pieceHash?: string;
  job: { status: string; step: string; pct: number; error?: string; exported?: boolean } | null;
  draft: { recipe?: TrailerRecipe; at?: number; source?: string; error?: string; errorAt?: number } | null;
  song: string;
  /** This documentary's template ('' with no script), the one its next script is asked in, and the last trailer made */
  template: {
    current: TrailerTemplate | '';
    suggested: TrailerTemplate;
    /** The documentary's other trailer (this one must not repeat it), null while it has no script */
    other?: { slot: TrailerSlot; template: TrailerTemplate; title: string; built: boolean } | null;
    /** The years the narration names; «Línea del tiempo» needs timelineMinYears different ones */
    voiceYears?: number[];
    /** (12/23/2026) The days and clock times it names, which count as dates too */
    voiceMoments?: number;
    timelineMinYears?: number;
  } | null;
  /** Tráiler 3: its own scenes, made in Vids or Gemini (each one done, its tries, its last review) */
  povShots?: Array<{ n: number; done: boolean; attempts: number; verdict: string; last: string }>;
  /** (12/28/2026) What is wrong with the script before it is mounted, and its own scenes' folder */
  issues?: Array<{ code: string; text: string; stops: boolean; must?: boolean; line?: number }>;
  checks?: ShortChecksState | null;
  ownScenes?: { folder: string; path: string; ready: number[]; missing: Array<{ n: number; file: string; changed?: boolean }> } & OwnScenesState | null;
}
/** TikTok only pays for videos longer than one minute: the Mac never makes a trailer shorter than this */
const TIKTOK_MIN_SEC = 62;
const templateOf = (r: { template?: string } | null | undefined): TrailerTemplate =>
  r?.template === 'timeline' || r?.template === 'pov' || r?.template === 'mystery' ? r.template : 'epic';
/** Publication texts of the trailer, as every viral clip has them */
interface TrailerTexts {
  title: string;
  socialCaption: string;
  hashtags: string;
  pinnedComment: string;
}
/** "Published" mark of the trailer, set by hand as on every viral clip (`at`: when it was last changed, ms) */
export interface TrailerPublishedMark {
  published: boolean;
  publishedAt?: string;
  publishedNetworks?: ViralSocialNetwork[];
  at: number;
}
/** The finished trailer as the clip list names it */
export interface TrailerSummary {
  docId: string;
  slot: TrailerSlot;
  title: string;
  durationSec: number;
  saved?: boolean;
  published: boolean;
  publishedNetworks?: ViralSocialNetwork[];
  /** When it was marked as published (ms; 0 when it is not): it moves its documentary up the list */
  publishedAt: number;
  template: TrailerTemplate;
}
const markOf = (raw: any): TrailerPublishedMark => {
  const publishedNetworks = normalizePublishedNetworks(raw?.publishedNetworks);
  const published = Boolean(raw?.published) || publishedNetworks.length > 0;
  return {
    published,
    publishedAt: published && raw?.publishedAt ? String(raw.publishedAt) : undefined,
    ...(published && publishedNetworks.length > 0 ? { publishedNetworks } : {}),
    at: Number(raw?.publishedChangedAt ?? raw?.at) || 0,
  };
};
const textsOf = (raw: any): TrailerTexts => ({
  title: String(raw?.title || ''),
  socialCaption: String(raw?.socialCaption || ''),
  hashtags: String(raw?.hashtags || ''),
  pinnedComment: String(raw?.pinnedComment || ''),
});

/** Gemini orders from Viral Clips travel under this stage number (never a real stage) */
const TRAILER_GEMINI_STAGE = 970;
const SCRIPT_WAIT_MS = 12 * 60 * 1000;

const numbersOf = (text: string): number[] =>
  String(text || '')
    .split(/[^0-9]+/)
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0);
const wordsOf = (text: string): number => String(text || '').trim().split(/\s+/).filter(Boolean).length;

/** Length of the trailer a script gives, in seconds (the voice at trailer pace plus cards, burst and end card). */
function estimateTrailerSec(r: TrailerRecipe): number {
  if (templateOf(r) === 'pov' || templateOf(r) === 'mystery') {
    // A slower voice with room around each line (the Mac never makes it shorter than one minute)
    const n = r.lines.length;
    const words = r.lines.reduce((sum, l) => sum + wordsOf(l.text), 0);
    const cards = templateOf(r) === 'mystery' ? r.cards.filter((c) => c.text.trim()).length * 2.2 + 1.2 : 0;
    return Math.round(words / 2.2 + Math.max(0, n - 1) * 2.2 + cards + 4);
  }
  if (templateOf(r) === 'timeline') {
    // As the Mac lays it out: the first year on black, each date with its air, the run of years, the frozen
    // counter, the climax and its burst, «HOY» and the end card
    const n = r.lines.length;
    if (n < 6) return 0;
    const say = (i: number) => wordsOf(r.lines[i].text) / 2.6;
    let s = 1.8;
    for (let i = 0; i < n - 3; i++) s += Math.max(i === 0 ? 4.8 : 6.6, (i === 0 ? 0.25 : 0.9) + say(i) + 1.1);
    const rush = (r.rush || []).length;
    s += rush >= 8 ? 12 : Math.max(7.2, rush * 1.5);
    s += 1.2;
    s += Math.max(2.4, 0.7 + say(n - 3)) + Math.min(6, r.burst.length) * 0.5;
    s += Math.max(4.8, 1.7 + say(n - 2));
    s += 3.2 + say(n - 1);
    return Math.round(s);
  }
  const words = r.lines.reduce((sum, l) => sum + wordsOf(l.text), 0);
  const cards = r.cards.filter((c) => c.text.trim()).length;
  return Math.round(words / 2.6 + r.lines.length * 0.55 + cards * 1.2 + Math.min(14, r.burst.length) * 0.4 + 1.7 + 4);
}

export function ViralTrailerPanel(props: {
  docId: string;
  /** Which of the documentary's two trailers this panel shows */
  slot: TrailerSlot;
  /** The switch between the two trailers, shown in the panel's header */
  slotTabs?: React.ReactNode;
  docTitle: string;
  api: (pathname: string) => string;
  media: (url: string) => string;
  /** Sends an order to Gemini Web (straight to the extension on the Mac, through the Mac from any other device) */
  onAskGemini: (prompt: string) => void;
  notify: (text: string) => void;
  /** Single universal description and pinned comment for all networks */
  describe: (caption: string, hashtags: string, lang?: ViralLang) => string;
  pinned: (comment: string, lang?: ViralLang) => string;
  /** Documentary YouTube URL (shared with viral clips; copied for Stories link sticker) */
  youtubeUrl: string;
  onYoutubeUrl: (url: string) => void;
  CopyButton: React.ComponentType<{ getText: () => string; label: string; disabled?: boolean; look?: 'link' | 'box' }>;
  /** Call to tap the link (for the story's link sticker): the text shown now and a way to pick another */
  tapHereText: string;
  /** The same call in English (the one «Otro texto» picked) */
  tapHereTextEn?: string;
  onOtherTapHere: () => void;
  /** Newest "published" mark known outside the Mac (waiting on this device, or made on another with the Mac off) */
  publishedMark?: TrailerPublishedMark | null;
  /** Keeps a new "published" mark (the Mac, or GitHub while it is off) */
  onPublished: (mark: TrailerPublishedMark) => void;
  /** What the clip list shows of the trailer (null while there is none made) */
  onSummary?: (summary: TrailerSummary | null) => void;
  /** This trailer has a script: called with its documentary */
  onScript?: (docId: string) => void;
}) {
  const { docId, slot, api, media } = props;
  // The studio's notices show at the top of Viral Clips, out of sight while this panel is in view: the last
  // one is also shown here, under the panel's buttons
  const [note, setNote] = useState('');
  const docIdRef = useRef(docId);
  docIdRef.current = docId;
  const notify = (text: string) => {
    setNote(text);
    props.notify(text);
  };
  const [info, setInfo] = useState<TrailerInfo | null>(null);
  const [recipe, setRecipe] = useState<TrailerRecipe | null>(null);
  const [dirty, setDirty] = useState(false);
  const [open, setOpen] = useState(false);
  const [waitingScriptSince, setWaitingScriptSince] = useState(0);
  const [phase, setPhase] = useState<'' | 'song' | 'render' | 'cover'>('');
  /** Who makes this trailer's song: Flow Music unless Suno is picked here */
  const [songEngine, setSongEngine] = useState<MusicEngine>(DEFAULT_MUSIC_ENGINE);
  const [savingToFolder, setSavingToFolder] = useState(false);
  const saveToFolder = async () => {
    if (savingToFolder) return;
    setSavingToFolder(true);
    try {
      const resp = await fetch(api('/api/viral-clips/trailer/save-to-folder'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, slot }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        notify(`⚠️ ${data.error || 'No se pudo guardar el tráiler en la carpeta.'}`);
        return;
      }
      notify(`✅ Tráiler ${trailerNumber(slot)} guardado en 07_Viral_Clips: ${String(data.savedInDocFolder || '').split('/').pop()}`);
      void load();
    } catch {
      notify('⚠️ No se pudo conectar con la Mac para guardar el tráiler.');
    } finally {
      setSavingToFolder(false);
    }
  };
  // The trailer's cover (its last frame): the frames it can be taken from, as for the other viral clips
  // The cover picker is always open under a finished trailer, as in Viral Clips (12/08/2026)
  const coverOpen = true;
  const [coverCands, setCoverCands] = useState<{
    candidates: Array<{ clip: number; sec: number; role: string; url: string; trailerSec: number; faces?: ViralFaceBox[]; focusX?: number; fromDoc?: boolean }>;
    chosen: { clip: number; sec: number; focusX?: number } | null;
    /** The list holds every scene of the documentary, not only the trailer's */
    all?: boolean;
    needsMontage?: boolean;
    titleLines: string[];
    titleTopPct: number;
    docStyle: ViralDocStyle | null;
    logo: { url: string; xPct: number; yPct: number; wPct: number; opacity: number } | null;
  } | null>(null);
  // The frame picked in the picker and not saved yet (null: nothing picked; sec undefined: the automatic one)
  // (focusX: the framing moved by hand, 0 left … 1 right)
  const [coverPick, setCoverPick] = useState<{ sec?: number; focusX?: number } | null>(null);
  // «Ver todas las escenas del documental» (12/12/2026): the picker also offers the scenes the trailer does not show
  const [coverAll, setCoverAll] = useState(false);
  // The picked frame cut again with the framing moved by hand (what the picker shows big while it is moved)
  const [coverFrame, setCoverFrame] = useState<{ sec: number; focusX: number; url: string; faces: ViralFaceBox[] } | null>(null);
  // Captions on/off chosen and not saved yet: applied when «Guardar el tráiler» is pressed (or at the next
  // montage), as a picked cover is; switching it creates nothing (null = no change)
  const [captionsPick, setCaptionsPick] = useState<boolean | null>(null);
  useEffect(() => setCaptionsPick(null), [docId, slot]);
  const [coverLoading, setCoverLoading] = useState(false);
  const [songNote, setSongNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [texts, setTexts] = useState<TrailerTexts | null>(null);
  const [textsDirty, setTextsDirty] = useState(false);
  const [editTexts, setEditTexts] = useState(false);
  const [offline, setOffline] = useState(false);
  // The Mac's server answers for another trailer than this one: it is older than trailers 3 and 4 (12/18/2026) and
  // would take this one for trailer 1, so nothing here may be asked of it until it is restarted
  const [serverLacksSlot, setServerLacksSlot] = useState(false);
  // The trailer's own switches, kept on the Mac (captions on or off); they count from the next montage
  const [settings, setSettings] = useState<{ captionsOff: boolean; lang: ViralLang; povEngine?: 'VIDS' | 'GEMINI' } | null>(null);
  // The language of the next montage (12/09/2026): its voice, captions, cards, title and publication texts
  // (English by default since 12/10/2026)
  const trailerLang: ViralLang = settings?.lang || 'en';
  const tapHereShown = trailerLang === 'en' ? props.tapHereTextEn || VIRAL_TAP_HERE_TEXTS_EN[0] : props.tapHereText;
  const saveSettings = async (patch: { captionsOff?: boolean; lang?: ViralLang; povEngine?: 'VIDS' | 'GEMINI' }) => {
    setSettings((prev) => ({ captionsOff: false, lang: 'en' as ViralLang, ...(prev || {}), ...patch }));
    try {
      const r = await fetch(api('/api/viral-clips/trailer/settings'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, slot, ...patch }),
      });
      const data = r.ok ? await r.json() : null;
      if (!data?.ok) throw new Error(data?.error || 'sin respuesta');
      if (docId === docIdRef.current)
        setSettings({
          captionsOff: data.settings?.captionsOff === true,
          lang: viralLangOf(data.settings?.lang),
          povEngine: data.settings?.povEngine === 'GEMINI' ? 'GEMINI' : 'VIDS',
        });
      // The publication texts on screen are the chosen language's
      if (patch.lang) {
        textsDirtyRef.current = false;
        setTextsDirty(false);
        void load();
      }
    } catch (e: any) {
      notify(`⚠️ No se pudo guardar el ajuste del tráiler: ${e?.message || e}`);
    }
  };
  // The template chosen by hand for the next script ('': the documentary's turn, as the Mac says)
  const [chosenTemplate, setChosenTemplate] = useState<TrailerTemplate | ''>('');
  // The template the next script is asked in: the one chosen by hand, or the documentary's turn
  // «Línea del tiempo» tells the story by its dates: a documentary whose narration names too few years (the
  // Video 30 all happens in 1200) can only go «Épico»
  const voiceYears = info?.template?.voiceYears;
  const timelineFits =
    !Array.isArray(voiceYears) || voiceYears.length + (Number(info?.template?.voiceMoments) || 0) >= (info?.template?.timelineMinYears || 4);
  // (trailer 5 always can: Gemini completes the dates that are missing, with their source)
  const recipeIsTimeline = recipe ? templateOf(recipe) === 'timeline' : info?.template?.current === 'timeline';
  const nextTemplate: TrailerTemplate = fixedTemplateOf(slot) || (timelineFits ? chosenTemplate : '') || info?.template?.suggested || 'epic';
  const [pub, setPub] = useState<TrailerPublishedMark>({ published: false, at: 0 });
  // The newest mark wins, wherever it comes from
  const takeMark = (m: TrailerPublishedMark) => setPub((prev) => (m.at > prev.at ? m : prev));
  const textsDirtyRef = useRef(false);
  textsDirtyRef.current = textsDirty;
  const loadedDraftAtRef = useRef(0);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  // What the montage or the cover change under way was asked for: only to be seen here, or to be saved
  const lastActionRef = useRef<'preview' | 'save'>('preview');

  const load = async (): Promise<TrailerInfo | null> => {
    try {
      const resp = await fetch(api(`/api/viral-clips/trailer?docId=${encodeURIComponent(docId)}&slot=${slot}`), { cache: 'no-store' });
      const data = resp.ok ? await resp.json() : null;
      // An answer for the documentary shown before is dropped: nothing of it stays under this one
      if (docId !== docIdRef.current) return null;
      if (!data?.ok) throw new Error('not ready');
      if (Number(data.slot || 1) !== slot) {
        setServerLacksSlot(true);
        return null;
      }
      setServerLacksSlot(false);
      setOffline(false);
      const shownLang: ViralLang = viralLangOf(data.settings?.lang);
      if (!textsDirtyRef.current) setTexts(textsOf(shownLang === 'en' ? data.textsEn || {} : data.texts));
      takeMark(markOf(data.published));
      if (data.settings && typeof data.settings === 'object') {
        setSettings({ captionsOff: data.settings.captionsOff === true, lang: shownLang, povEngine: data.settings.povEngine === 'GEMINI' ? 'GEMINI' : 'VIDS' });
      }
      const next: TrailerInfo = {
        trailer: data.trailer || null,
        job: data.job || null,
        draft: data.draft || null,
        song: String(data.song || ''),
        template: data.template && typeof data.template === 'object' ? data.template : null,
        povShots: Array.isArray(data.povShots) ? data.povShots : undefined,
        issues: Array.isArray(data.issues) ? data.issues : [],
        checks: data.checks && typeof data.checks === 'object' ? data.checks : null,
        ownScenes: data.ownScenes && typeof data.ownScenes === 'object' ? data.ownScenes : null,
      };
      setInfo(next);
      if (next.draft?.recipe || next.trailer?.recipe) props.onScript?.(docId);
      // The script on screen follows the saved one unless it is being edited
      const saved = next.draft?.recipe || next.trailer?.recipe || null;
      const savedAt = Number(next.draft?.recipe ? next.draft?.at : next.trailer?.builtAt) || 0;
      if (saved && !dirtyRef.current && savedAt !== loadedDraftAtRef.current) {
        loadedDraftAtRef.current = savedAt;
        setRecipe(JSON.parse(JSON.stringify(saved)));
      }
      return next;
    } catch {
      if (docId !== docIdRef.current) return null;
      // The Mac does not answer: the copy of the texts kept on GitHub is shown meanwhile
      if (!infoRef.current) {
        try {
          const safeId = `${docId.replace(/[^a-zA-Z0-9_-]+/g, '_')}${slot > 1 ? `_${slot}` : ''}`;
          const resp = await fetch(`${import.meta.env.BASE_URL}data/viral_trailer_${safeId}.json?t=${Date.now()}`, { cache: 'no-store' });
          const copy = resp.ok ? await resp.json() : null;
          if (copy && String(copy.docId || '') === docIdRef.current && (copy.socialCaption || copy.pinnedComment)) {
            if (!textsDirtyRef.current) setTexts(textsOf(copy));
            if (copy.youtubeUrl && !props.youtubeUrl) props.onYoutubeUrl(String(copy.youtubeUrl));
            takeMark(markOf(copy));
            setOffline(true);
          }
        } catch {}
      }
      return null;
    }
  };
  const infoRef = useRef<TrailerInfo | null>(null);
  infoRef.current = info;
  // A trailer whose light copy (the one the page plays) is still being made: asked again until it is there
  const lightPendingFile = info?.trailer && !info.trailer.lightUrl ? String(info.trailer.fileName || '') : '';
  useEffect(() => {
    if (!lightPendingFile) return;
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      if (tries > 100) clearInterval(timer); // up to 13 min: the copies are made in background priority
      else void load();
    }, 8000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lightPendingFile, docId, slot]);

  useEffect(() => {
    setInfo(null);
    setRecipe(null);
    setDirty(false);
    setWaitingScriptSince(0);
    setPhase('');
    setSongNote('');
    setTexts(null);
    setTextsDirty(false);
    setEditTexts(false);
    setOffline(false);
    setNote('');
    setChosenTemplate('');
    setPub({ published: false, at: 0 });
    loadedDraftAtRef.current = 0;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId]);

  // A mark made elsewhere (waiting on this device, or on GitHub from another one) that is newer than the shown one
  const outsideMark = props.publishedMark || null;
  useEffect(() => {
    if (outsideMark && outsideMark.at > pub.at) setPub(outsideMark);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outsideMark?.at, pub.at]);

  // The clip list carries a row for the finished trailer
  const summaryBuiltAt = info?.trailer ? Number(info.trailer.builtAt) || 1 : 0;
  const summaryDur = Math.round(Number(info?.trailer?.durationSec) || 0);
  const summaryTitle = String(texts?.title || '');
  const summaryTemplate = templateOf(info?.trailer?.recipe);
  const summarySaved = Boolean(info?.trailer && (info.trailer.saved === true || (info.trailer.saved === undefined && info.trailer.savedInDocFolder)));
  const summaryNetworksKey = normalizePublishedNetworks(pub.publishedNetworks).join(',');
  useEffect(() => {
    props.onSummary?.(
      summaryBuiltAt
        ? {
            docId,
            slot,
            title: summaryTitle,
            durationSec: summaryDur,
            saved: summarySaved,
            published: pub.published,
            publishedNetworks: pub.publishedNetworks,
            publishedAt: pub.published ? pub.at || Date.parse(pub.publishedAt || '') || 0 : 0,
            template: summaryTemplate,
          }
        : null
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId, summaryBuiltAt, summaryDur, summaryTitle, summarySaved, pub.published, summaryNetworksKey, pub.at, summaryTemplate]);

  // While something is on its way (Gemini's script, the montage) the Mac is asked every few seconds
  const jobRunning = info?.job?.status === 'running';
  useEffect(() => {
    if (!waitingScriptSince && !jobRunning && !phase) return;
    const timer = window.setInterval(() => void load(), 4000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingScriptSince, jobRunning, phase, docId]);

  // With the Mac off it keeps being asked, slowly: when it comes back the whole panel returns by itself
  useEffect(() => {
    if (info) return;
    const timer = window.setInterval(() => void load(), 20000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info, docId]);

  const saveTexts = async () => {
    if (!texts || busy) return;
    setBusy(true);
    try {
      const resp = await fetch(api('/api/viral-clips/trailer/texts'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, slot, ...texts, lang: trailerLang }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        notify(`⚠️ ${data.error || 'No se pudieron guardar los textos.'}`);
        return;
      }
      setTextsDirty(false);
      setTexts(textsOf(data.texts));
      notify('💾 Textos del tráiler guardados.');
    } catch {
      notify('⚠️ No se pudo conectar con la Mac para guardar los textos.');
    } finally {
      setBusy(false);
    }
  };

  // Gemini's script has arrived (or failed)
  useEffect(() => {
    if (!waitingScriptSince) return;
    const d = info?.draft;
    if (d?.recipe && Number(d.at) > waitingScriptSince) {
      setWaitingScriptSince(0);
      setOpen(true);
      notify(`🎬 Gemini escribió el guion del Tráiler ${trailerNumber(slot)}. Revísalo y pulsa «Vista previa» para verlo montado.`);
    } else if (Number(d?.errorAt) > waitingScriptSince) {
      setWaitingScriptSince(0);
      notify(`⚠️ El guion del tráiler llegó incompleto (${d?.error || 'no se pudo leer'}). Vuelve a pedirlo.`);
    } else if (Date.now() - waitingScriptSince > SCRIPT_WAIT_MS) {
      setWaitingScriptSince(0);
      notify('⚠️ Pasaron 12 minutos sin el guion de Gemini. Si llega más tarde, aparecerá aquí al volver a abrir el documental.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info, waitingScriptSince]);

  // The montage finished (or failed)
  const lastJobStatusRef = useRef('');
  useEffect(() => {
    const st = info?.job?.status || '';
    const saving = lastActionRef.current === 'save';
    if (phase === 'cover' && st === 'done') {
      setPhase('');
      setCoverCands(null);
      notify(
        saving
          ? `✅ Tráiler ${trailerNumber(slot)} guardado en 07_Viral_Clips, con la portada elegida.`
          : `🖼️ Portada puesta en la vista previa del Tráiler ${trailerNumber(slot)}. Pulsa «Guardar el tráiler» para guardarlo.`
      );
    } else if (phase === 'cover' && st === 'error') {
      setPhase('');
      notify(`⚠️ No se pudo cambiar la portada: ${String(info?.job?.error || '').slice(0, 220)}`);
    }
    if (phase === 'render' && lastJobStatusRef.current === 'running' && st === 'done') {
      setPhase('');
      notify(
        saving
          ? `✅ Tráiler ${trailerNumber(slot)} guardado en 07_Viral_Clips.`
          : `👁 Vista previa del Tráiler ${trailerNumber(slot)} lista: revísala abajo y, cuando te guste, pulsa «Guardar el tráiler».`
      );
    } else if (phase === 'render' && st === 'error') {
      setPhase('');
      notify(
        info?.job?.error === 'Parado.'
          ? `⏹️ Tráiler ${trailerNumber(slot)} parado.`
          : `⚠️ El tráiler no se pudo montar: ${String(info?.job?.error || '').slice(0, 220)}`
      );
    }
    lastJobStatusRef.current = st;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info]);

  // Gemini could not complete an order from this screen: the script is not coming
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || msg.source !== 'HUELLAS_EXTENSION') return;
      if (Number(msg.stageNumber) === TRAILER_GEMINI_STAGE && msg.status === 'ERROR') setWaitingScriptSince(0);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const edit = (change: (r: TrailerRecipe) => void) => {
    setRecipe((prev) => {
      if (!prev) return prev;
      const next: TrailerRecipe = JSON.parse(JSON.stringify(prev));
      change(next);
      return next;
    });
    setDirty(true);
  };

  /** Its picture or its movement is another than the one its file was made from */
  const sceneChanged = (sh: TrailerOwnShot): boolean => {
    if (sh.sceneOk) return false;
    const was = (info?.draft?.recipe || info?.trailer?.recipe)?.shots?.find((o: TrailerOwnShot) => o.n === sh.n);
    return Boolean(was && (was.image !== sh.image || was.motion !== sh.motion)) || (info?.ownScenes?.missing || []).some((m) => m.n === sh.n && m.changed);
  };
  const sceneLacks = (sh: TrailerOwnShot): boolean => sceneChanged(sh) || (!sh.sceneOk && (info?.ownScenes?.missing || []).some((m) => m.n === sh.n));

  const saveScript = async (): Promise<boolean> => {
    if (!recipe) return false;
    try {
      const resp = await fetch(api('/api/viral-clips/trailer/recipe'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // (the version opened here: the Mac does not write over another one)
        body: JSON.stringify({ docId, slot, recipe, baseAt: loadedDraftAtRef.current }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        notify(`⚠️ ${data.error || 'No se pudo guardar el guion.'}`);
        return false;
      }
      loadedDraftAtRef.current = Number(data.at) || 0;
      setDirty(false);
      if (data.draft?.recipe) setRecipe(JSON.parse(JSON.stringify(data.draft.recipe)));
      setInfo((prev) => (prev ? { ...prev, draft: data.draft || prev.draft } : prev));
      // (what was wrong with it is checked again)
      void load();
      return true;
    } catch {
      notify('⚠️ No se pudo conectar con la Mac para guardar el guion.');
      return false;
    }
  };

  /** `onlyScenes`: the new scenes of the script that is there, whose sentences stay as they are */
  const askScript = async (onlyScenes = false) => {
    if (waitingScriptSince || busy) return;
    if (onlyScenes && dirty) {
      if (!(await saveScript())) return;
    } else if (dirty && !window.confirm('Tienes cambios sin guardar en el guion. Si pides uno nuevo a Gemini, se pierden. ¿Seguir?')) return;
    setBusy(true);
    const askedFor = docId;
    try {
      let data: any = {};
      let ok = false;
      let tunnelRetries = 0;
      let lastStatus = 0;
      let lastWasTunnelError = false;
      // The user said a trailer already posted may have another script
      let replacePosted = false;
      // If the Cloudflare tunnel rotates mid-request (5xx / non-JSON / network error), evict the dead URL, refresh
      // the live tunnel and retry automatically instead of showing a vague generic failure.
      for (let tries = 0; ; tries++) {
        let resp: Response | null = null;
        let parsedJson = false;
        data = {};
        ok = false;
        try {
          resp = await fetch(
            api(`/api/viral-clips/trailer/order?docId=${encodeURIComponent(docId)}&slot=${slot}&template=${encodeURIComponent(nextTemplate)}${replacePosted ? '&replace=1' : ''}${onlyScenes ? '&only=scenes' : ''}`),
            { cache: 'no-store' }
          );
          const rawText = await resp.text().catch(() => '');
          const trimmed = rawText.trim();
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
              data = JSON.parse(trimmed);
              parsedJson = Boolean(data && typeof data === 'object');
            } catch {
              parsedJson = false;
            }
          }
          ok = resp.ok && parsedJson && Boolean(data.ok);
        } catch {
          resp = null;
        }
        const isTunnelFailure =
          !resp ||
          !parsedJson ||
          (!resp.ok && (resp.status >= 500 || (resp.status === 404 && !isLocalMediaRuntimeOrigin())));
        if (isTunnelFailure) {
          lastWasTunnelError = true;
          lastStatus = resp ? resp.status : 0;
          if (tunnelRetries < 3 && docIdRef.current === askedFor) {
            tunnelRetries += 1;
            notify(`🔄 La conexión con la Mac se está reconectando (intento ${tunnelRetries}/3)…`);
            if (!isLocalMediaRuntimeOrigin()) {
              const deadOrigin = getMediaBridgeSnapshot().activeOrigin;
              if (deadOrigin) evictDeadMediaBridgeOrigin(deadOrigin);
              await refreshLiveMacMediaTunnelUrl({ force: true, allowRelayWake: true }).catch(() => '');
            }
            await new Promise((r) => window.setTimeout(r, 4000));
            if (docIdRef.current !== askedFor) return;
            continue;
          }
          break;
        }
        lastWasTunnelError = false;
        lastStatus = resp.status;
        if (data.published && !replacePosted && docIdRef.current === askedFor) {
          if (!window.confirm(`${data.error}\n\nEl guion anterior se guarda aparte, y el video publicado no cambia mientras no montes otro. ¿Pedir otro guion de todos modos?`)) return;
          replacePosted = true;
          continue;
        }
        if (!data.downloading || tries >= 120 || docIdRef.current !== askedFor) break;
        notify(`☁️ ${data.error} Cuando estén todas, se pide el guion a Gemini solo.`);
        await new Promise((r) => window.setTimeout(r, 10000));
      }
      if (docIdRef.current !== askedFor) return;
      if (!ok || !data.prompt) {
        if (data.error) {
          notify(`⚠️ ${data.error}`);
        } else if (lastWasTunnelError) {
          notify(
            `⚠️ Se cortó la conexión con el túnel de la Mac${lastStatus ? ` (HTTP ${lastStatus})` : ''}. Espera unos segundos y vuelve a pulsar «Pedir guion».`
          );
        } else {
          notify('⚠️ No se pudo preparar el pedido del guion.');
        }
        return;
      }
      setDirty(false);
      setWaitingScriptSince(Date.now());
      props.onAskGemini(String(data.prompt));
      notify(
        onlyScenes ? `🎬 Pedidas a Gemini las escenas nuevas del Tráiler ${trailerNumber(slot)}. Las frases se quedan como están.` : `🎬 Pedido a Gemini: el guion del Tráiler ${trailerNumber(slot)} (${TEMPLATE_NAME[templateOf({ template: data.template || nextTemplate })]}). Cuando responda, aparecerá aquí para que lo revises.`
      );
    } catch {
      notify('⚠️ No se pudo conectar con la Mac para pedir el guion.');
    } finally {
      setBusy(false);
    }
  };

  /** Asks for the song and hands it to the Mac. Resolves when the song is saved. */
  const makeSong = async (): Promise<boolean> => {
    if (!isHuellasExtensionDetected()) return false;
    // A trailer song asked from another device is being made by this page for it (TrailerSongRelay)
    if ((window as any).__HUELLAS_TRAILER_SONG_RELAY__ || (window as any).__HUELLAS_HOOK_SONG_BUSY__) {
      notify('⚠️ Ahora se está creando otra canción (la de un tráiler pedido desde otro dispositivo, o la del gancho). Cuando termine, vuelve a pulsar «Vista previa».');
      return false;
    }
    // One song at a time: a documentary song under way would be cut short by this one
    if ((window as any).__HUELLAS_SUNO_TRACK_BUSY__) {
      notify('⚠️ Ahora se está creando una canción del documental (Etapa 8). Cuando termine, vuelve a pulsar «Vista previa».');
      return false;
    }
    // Both trailers' songs come back under the same track number: one at a time
    const busyWith = Number((window as any).__HUELLAS_TRAILER_SONG_SLOT__) || 0;
    if (busyWith && busyWith !== slot) {
      notify(`⚠️ Ahora se está creando la canción del Tráiler ${trailerNumber(busyWith)}. Cuando termine, vuelve a pulsar «Vista previa».`);
      return false;
    }
    (window as any).__HUELLAS_TRAILER_SONG_SLOT__ = slot;
    // (the same order the Mac's relay sends for a device without the extension: src/utils/trailerSong.ts)
    const styles = trailerSongStyles(recipe ? { ...recipe, template: templateOf(recipe) } : null);
    // (the script it is made for: another one that comes meanwhile does not take it)
    const scriptAt = Number(recipe?.originalAt) || 0;
    setSongNote(`Pidiendo la canción a ${musicEngineName(songEngine)}…`);
    try {
      const dataUrl = await requestTrailerSong(songEngine, styles, trailerSongTitle(props.docTitle, slot), setSongNote);
      setSongNote('Canción recibida; guardándola en la Mac…');
      const resp = await fetch(api('/api/viral-clips/trailer/music'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, slot, audioDataUrl: dataUrl, scriptAt }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) throw String(data.error || 'La Mac no pudo guardar la canción.');
      setSongNote('');
      return true;
    } catch (why) {
      setSongNote('');
      notify(`⚠️ ${String(why).replace(/^\s*(⚠️|🛑)\s*/u, "")}`);
      return false;
    } finally {
      if (Number((window as any).__HUELLAS_TRAILER_SONG_SLOT__) === slot) (window as any).__HUELLAS_TRAILER_SONG_SLOT__ = 0;
    }
  };

  /** Mounts the trailer: `save` false only to be seen here («Vista previa»), true also into 07_Viral_Clips («Guardar»). */
  const createTrailer = async (newSong: boolean, save = false) => {
    if (phase || busy || !recipe) return;
    setBusy(true);
    lastActionRef.current = save ? 'save' : 'preview';
    try {
      if (dirty && !(await saveScript())) return;
      const fresh = (await load()) || info;
      if (fresh?.job?.status === 'running') {
        setPhase('render');
        return;
      }
      // What would make the trailer be turned down is asked about before its song and its voice are made
      const wrong = (fresh?.issues || []).filter((i) => i.stops);
      const must = (fresh?.issues || []).filter((i) => i.must);
      if (must.length > 0) {
        notify(`⚠️ ${must.map((i) => i.text).join(' ')} Se arregla en «Revisar el guion».`);
        return;
      }
      if (wrong.length > 0 && !window.confirm(`Este guion tiene ${wrong.length === 1 ? 'un fallo' : `${wrong.length} fallos`}:\n\n${wrong.map((i) => `• ${i.text}`).join('\n')}\n\n¿Montarlo de todos modos?`)) return;
      const missing = fresh?.ownScenes?.missing || [];
      if (missing.length > 0) {
        notify(`⚠️ Faltan ${missing.length} escenas nuevas de este tráiler: van en ${fresh?.ownScenes?.folder || '07_Viral_Clips'}. Abajo está la lista con lo que se pide de cada una.`);
        return;
      }
      // Without the extension on this device (the iPhone) the song is asked through the Mac: its Huellas page in
      // Chrome takes the order, the song is made there, and the montage starts by itself when it arrives (12/10/2026)
      let songOrder: { engine: MusicEngine; styles: string; songTitle: string } | null = null;
      if (newSong || !fresh?.song) {
        if (isHuellasExtensionDetected()) {
          setPhase('song');
          const ok = await makeSong();
          if (!ok) {
            setPhase('');
            return;
          }
        } else {
          songOrder = {
            engine: songEngine,
            styles: trailerSongStyles(recipe ? { ...recipe, template: templateOf(recipe) } : null),
            songTitle: trailerSongTitle(props.docTitle, slot),
          };
        }
      }
      setPhase('render');
      // A cover picked and not saved yet goes into this montage, as a picked cover goes into a clip saved in Viral Clips
      const picked = coverPick && coverCands ? coverCands.candidates.find((c) => c.trailerSec === coverPick.sec) : undefined;
      const latestForHash = (newSong || !fresh?.song) && isHuellasExtensionDetected() ? (await load()) || fresh : fresh;
      const stopping = (latestForHash?.issues || fresh?.issues || []).filter((i) => i.stops);
      const confirmedReasons = stopping.map((i) => i.text);
      const confirmedPieceHash = latestForHash?.pieceHash || fresh?.pieceHash || '';
      if (stopping.length > 0 && !window.confirm(`Este tráiler tiene fallos o revisiones pendientes:\n\n${stopping.map((i) => `• ${i.text}`).join('\n')}\n\n¿Montarlo de todos modos? Quedará registrado.`)) {
        setPhase('');
        return;
      }
      const mount = (anyway: boolean) => fetch(api('/api/viral-clips/trailer/render'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId,
          slot,
          baseAt: loadedDraftAtRef.current,
          save,
          ...(anyway ? { anyway: true, confirmedReasons, confirmedPieceHash } : {}),
          ...(songOrder ? { songOrder } : {}),
          ...(picked ? { cover: { clip: picked.clip, sec: picked.sec, ...(coverPick?.focusX !== undefined ? { focusX: coverPick.focusX } : {}) } } : {}),
          ...(captionsPick !== null ? { captionsOff: !captionsPick } : {}),
        }),
      });
      const resp = await mount(stopping.length > 0);
      if (picked) setCoverPick(null);
      setCaptionsPick(null);
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        setPhase('');
        notify(`⚠️ ${data.error || 'No se pudo empezar el montaje.'}`);
        return;
      }
      lastJobStatusRef.current = 'running';
      if (data.waitingSong) {
        notify(
          `🎵 Canción pedida a la Mac: Huellas Master, abierto en Chrome de la Mac, se la pide a ${musicEngineName(songEngine)} y después el tráiler se monta solo (unos minutos).`
        );
      }
      void load();
    } catch {
      setPhase('');
      notify('⚠️ No se pudo conectar con la Mac para crear el tráiler.');
    } finally {
      setBusy(false);
    }
  };

  const trailerFile = String(info?.trailer?.fileName || '');
  useEffect(() => {
    setCoverCands(null);
  }, [docId, trailerFile]);
  // Another documentary or the other trailer: the picker starts again with the trailer's own scenes
  useEffect(() => {
    setCoverAll(false);
    setCoverPick(null);
    setCoverFrame(null);
  }, [docId, slot]);
  useEffect(() => {
    if (!coverOpen || coverCands || !trailerFile || offline) return;
    let cancelled = false;
    setCoverLoading(true);
    // Asked again when it fails (12/08/2026: on the iPhone the first try, while the Mac cut ~40 frames from the 4K
    // clips, could die in the tunnel and the picker stayed empty; the Mac keeps cutting, so a later try is quick)
    let attempt = 0;
    let retryTimer = 0;
    const MAX_ATTEMPTS = 5;
    const ask = (): Promise<any> => {
      attempt += 1;
      return fetch(api(`/api/viral-clips/trailer/cover-candidates?docId=${encodeURIComponent(docId)}&slot=${slot}${coverAll ? '&all=1' : ''}`), { cache: 'no-store' })
        .then((r) => r.json().catch(() => ({})))
        .catch(() => ({ ok: false, unreachable: true }))
        .then((d) => {
          if (cancelled || d?.ok || attempt >= MAX_ATTEMPTS) return d;
          return new Promise((resolve) => {
            retryTimer = window.setTimeout(() => resolve(ask()), 3000 * attempt);
          });
        });
    };
    ask()
      .then((d) => {
        if (cancelled || docIdRef.current !== docId) return;
        if (!d?.ok) {
          notify(
            d?.unreachable
              ? '⚠️ No se pudo conectar con la Mac para preparar las portadas.'
              : `⚠️ ${d?.error || 'No se pudieron preparar las portadas.'}`
          );
          return;
        }
        // (asking for every scene keeps what was picked: the same frames are still there)
        if (!d.all) setCoverPick(null);
        setCoverCands({
          candidates: Array.isArray(d.candidates) ? d.candidates : [],
          chosen: d.chosen || null,
          all: Boolean(d.all),
          needsMontage: Boolean(d.needsMontage),
          titleLines: Array.isArray(d.titleLines) ? d.titleLines : [],
          titleTopPct: Number(d.titleTopPct) || 13.5,
          docStyle: d.docStyle || null,
          logo: d.logo || null,
        });
        // A trailer made before covers could be chosen gets its cover data now: the saved cover shows after a reload
        if (d.coverUrl && !info?.trailer?.coverUrl) void load();
      })
      .catch(() => {
        if (!cancelled) notify('⚠️ No se pudo conectar con la Mac para preparar las portadas.');
      })
      .finally(() => {
        if (!cancelled) setCoverLoading(false);
      });
    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
      setCoverLoading(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coverOpen, coverCands, trailerFile, docId, offline]);
  // The picked frame with its framing moved by hand: cut again by the Mac a moment after the slider stops
  useEffect(() => {
    const fx = coverPick?.focusX;
    const sec = coverPick?.sec;
    if (fx === undefined || sec === undefined || !coverCands || offline) {
      setCoverFrame(null);
      return;
    }
    const cand = coverCands.candidates.find((c) => c.trailerSec === sec);
    if (!cand) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      fetch(
        api(`/api/viral-clips/trailer/cover-frame?docId=${encodeURIComponent(docId)}&slot=${slot}&clip=${cand.clip}&sec=${cand.sec}&focusX=${fx.toFixed(2)}`),
        { cache: 'no-store' }
      )
        .then((r) => r.json().catch(() => ({})))
        .then((d) => {
          if (!cancelled && d?.ok && d.url) setCoverFrame({ sec, focusX: fx, url: String(d.url), faces: Array.isArray(d.faces) ? d.faces : [] });
        })
        .catch(() => {});
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coverPick?.sec, coverPick?.focusX, coverCands, docId, slot, offline]);
  const chooseCover = async (clip: number, sec: number, save: boolean, focusX?: number) => {
    if (phase || jobRunning) return;
    setPhase('cover');
    lastActionRef.current = save ? 'save' : 'preview';
    try {
      const resp = await fetch(api('/api/viral-clips/trailer/cover'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, slot, clip, sec, save, ...(focusX !== undefined && clip > 0 ? { focusX } : {}) }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        setPhase('');
        notify(`⚠️ ${data.error || 'No se pudo cambiar la portada.'}`);
        return;
      }
      notify(save ? '💾 Poniendo la portada y guardando el tráiler (menos de un minuto)…' : '🖼️ Poniendo la portada en la vista previa (menos de un minuto)…');
      void load();
    } catch {
      setPhase('');
      notify('⚠️ No se pudo conectar con la Mac para cambiar la portada.');
    }
  };

  const trailer = info?.trailer || null;
  const job = info?.job || null;
  // Captions of the mounted trailer, and of the next save
  const mountedCaptionsOn = trailer ? trailer.captionsOff !== true : !settings?.captionsOff;
  const captionsOnShown = captionsPick ?? mountedCaptionsOn;
  const captionsDirty = captionsPick !== null && captionsPick !== mountedCaptionsOn;
  const coverJob = phase === 'cover' || /portada/i.test(job?.step || '');
  const working = Boolean(phase) || jobRunning;
  const scriptNewerThanTrailer = Boolean(trailer && info?.draft?.recipe && Number(info.draft.at) > Number(trailer.builtAt));
  // What «Vista previa» and «Guardar» have to do (12/10/2026): a new montage when the script, the language or the
  // captions changed since the one shown; only the last frame when just the cover did; nothing else otherwise
  const langDiffers = Boolean(trailer && viralLangOf(trailer.lang) !== trailerLang);
  const needsMount = !trailer || dirty || scriptNewerThanTrailer || langDiffers || captionsDirty;
  const coverSavedSec = coverCands?.chosen ? coverCands.candidates.find((c) => c.clip === coverCands.chosen!.clip)?.trailerSec : undefined;
  const coverPickSec = coverPick ? coverPick.sec : coverSavedSec;
  // (a framing moved by hand counts as a change even on the frame already saved)
  const coverSavedFx = coverCands?.chosen?.focusX;
  const coverDirty =
    Boolean(coverCands) &&
    coverPick !== null &&
    (coverPickSec !== coverSavedSec || (coverPick.focusX !== undefined && Math.abs(coverPick.focusX - (coverSavedFx ?? -1)) > 0.004));
  const pickedCover = coverDirty && coverPickSec !== undefined ? coverCands?.candidates.find((c) => c.trailerSec === coverPickSec) || null : null;
  // The copy in 07_Viral_Clips is this very trailer (older trailers carry no mark: they were saved when mounted)
  const trailerSaved = Boolean(trailer && (trailer.saved === true || (trailer.saved === undefined && trailer.savedInDocFolder)));
  const previewTrailer = () => {
    if (needsMount) return void createTrailer(false, false);
    if (coverDirty) return void chooseCover(pickedCover ? pickedCover.clip : 0, pickedCover ? pickedCover.sec : 0, false, coverPick?.focusX);
    notify('👁 La vista previa ya está al día: reprodúcela abajo.');
    document.querySelector(`[data-trailer-video="${slot}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  const saveTrailer = () => {
    if (needsMount) return void createTrailer(false, true);
    if (coverDirty) return void chooseCover(pickedCover ? pickedCover.clip : 0, pickedCover ? pickedCover.sec : 0, true, coverPick?.focusX);
    if (!trailerSaved) return void saveToFolder();
    notify(`✅ El Tráiler ${trailerNumber(slot)} ya está guardado en 07_Viral_Clips tal como se ve.`);
  };
  const stepLabel = phase === 'song' ? songNote || 'Creando la canción…' : job?.status === 'running' ? `${job.step} · ${job.pct}%` : '';
  const steps: Array<{ key: string; label: string; state: 'done' | 'now' | 'todo' }> = (() => {
    const voice = /voz/i.test(job?.step || '');
    // The song asked through the Mac (a device without the extension): the montage waits for it
    const songOnMac = jobRunning && /canci[oó]n/i.test(job?.step || '');
    const inRender = (phase === 'render' || jobRunning) && !songOnMac;
    return [
      { key: 'song', label: 'Canción', state: phase === 'song' || songOnMac ? 'now' : info?.song ? 'done' : 'todo' },
      { key: 'voice', label: 'Voz', state: inRender ? (voice ? 'now' : 'done') : 'todo' },
      { key: 'cut', label: 'Montaje', state: inRender && !voice ? 'now' : 'todo' },
    ];
  })();
  const field = 'w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs text-slate-100';

  if (serverLacksSlot) {
    return (
      <div data-viral-trailer-panel={slot} className="bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 space-y-3 text-xs scroll-mt-4">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-bold text-amber-300">🎬 Tráileres del documental</span>
          {props.slotTabs}
        </div>
        <p className="rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1.5 text-[11px] text-sky-200">
          El Tráiler {trailerNumber(slot)} ({TEMPLATE_NAME[fixedTemplateOf(slot) || 'epic']}) estará disponible cuando se reinicie el servidor de la Mac con la
          versión nueva. Mientras tanto no se puede pedir ni montar.
        </p>
      </div>
    );
  }
  return (
    <div data-viral-trailer-panel={slot} className="bg-[#14110d] border border-amber-500/25 rounded-2xl p-4 space-y-3 text-xs scroll-mt-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-bold text-amber-300">🎬 Tráileres del documental</span>
          {props.slotTabs}
        </div>
        <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-900 border border-slate-700 text-slate-300 shrink-0">
          {offline
            ? 'Copia guardada · Mac apagada'
            : working
              ? 'Creándose…'
              : trailer
                ? `${trailerSaved && !needsMount && !coverDirty ? 'Guardado' : 'Vista previa sin guardar'} · ${Math.round(Number(trailer.durationSec) || 0)} s`
                : recipe
                  ? 'Guion por revisar'
                  : 'Sin guion'}
        </span>
      </div>
      <p className="text-[11px] text-slate-400">
        Clips de más de un minuto (lo que TikTok pide para pagar) con escenas, frases y música nuevas, que no se repiten del
        documental ni de otro corto, y mandan a verlo completo. El <b className="text-slate-300">Tráiler 1</b> sale{' '}
        <b className="text-slate-300">Épico</b> (pantallas negras, ráfaga y pregunta), y el <b className="text-slate-300">Tráiler 5</b> es la{' '}
        <b className="text-slate-300">Línea del tiempo</b> (la historia por sus fechas, un contador que corre hasta el año clave, el
        clímax y «HOY», o el epílogo con su año). El <b className="text-slate-300">Tráiler 3</b> es{' '}
        <b className="text-slate-300">Tú estás ahí</b>: escenas propias en primera persona (la cámara son los ojos de alguien de la
        historia), hechas en Vids o Gemini, con una voz que te habla a ti. El <b className="text-slate-300">Tráiler 4</b> es{' '}
        <b className="text-slate-300">El misterio</b>: un enigma, pistas en pantallas negras y una pregunta que nunca se responde.
        Primero el guion, para que lo revises; después <b className="text-slate-300">Vista
        previa</b> para verlo montado y elegir idioma, subtítulos y portada; y <b className="text-slate-300">Guardar el tráiler</b>,
        que lo deja en 07_Viral_Clips.
      </p>

      {/* Description and comment: what gets copied when posting (also with the Mac off, from the copy on GitHub) */}
      {texts && (texts.socialCaption || texts.pinnedComment || (info && recipe)) && (
        <div className="space-y-2.5 border border-slate-800 rounded-xl p-3 bg-black/20">
          {offline && (
            <p className="rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1.5 text-[11px] text-sky-200">
              La Mac no responde: ves la copia guardada de los textos del tráiler{texts.title ? ` «${texts.title}»` : ''}. Puedes copiarlos; el
              video y el guion vuelven solos al encenderla.
            </p>
          )}
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold text-slate-300">📝 Descripción (todas las redes):</span>
              <props.CopyButton label="Copiar descripción" disabled={!texts.socialCaption} getText={() => props.describe(texts.socialCaption, texts.hashtags, trailerLang)} />
            </div>
            <p className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2.5 text-xs text-slate-200 break-words whitespace-pre-line">
              {texts.socialCaption ? props.describe(texts.socialCaption, texts.hashtags, trailerLang) : '— (aún sin descripción: escríbela en «Editar textos»)'}
            </p>
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold text-slate-300">📌 Comentario fijado (todas las redes):</span>
              <props.CopyButton label="Copiar comentario" disabled={!texts.pinnedComment} getText={() => props.pinned(texts.pinnedComment, trailerLang)} />
            </div>
            <p className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2.5 text-xs text-slate-200 break-words whitespace-pre-line">
              {texts.pinnedComment ? props.pinned(texts.pinnedComment, trailerLang) : '—'}
            </p>
          </div>
          {/* Documentary YouTube link (shared with viral clips; copied for Stories link sticker) */}
          <div className="space-y-1">
            <span className="text-[11px] font-bold text-slate-300 block">
              🔗 Enlace del documental en YouTube (para Stories):
            </span>
            <div className="flex items-center gap-2">
              <input
                type="url"
                inputMode="url"
                value={props.youtubeUrl}
                onChange={(e) => props.onYoutubeUrl(e.target.value)}
                placeholder="https://youtu.be/…"
                className="flex-1 min-w-0 bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-base sm:text-xs text-sky-300"
              />
              <props.CopyButton
                look="box"
                label="📋 Copiar"
                disabled={!props.youtubeUrl.trim()}
                getText={() => props.youtubeUrl.trim()}
              />
            </div>
            {offline && <p className="text-[10px] text-slate-500">Con la Mac apagada el enlace sirve para copiar, pero no se guarda.</p>}
          </div>
          {/* Call to tap the link: every network */}
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-[11px] font-bold text-slate-300">👆 Texto del enlace:</span>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={props.onOtherTapHere}
                  title="Cambiar por otro de los textos, al azar"
                  className="text-[11px] text-sky-300 hover:text-sky-200 cursor-pointer"
                >
                  🔄 Otro texto
                </button>
                <props.CopyButton label="Copiar texto del enlace" getText={() => tapHereShown} />
              </div>
            </div>
            <p className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2.5 text-xs text-slate-300 break-words">{tapHereShown}</p>
          </div>
          {/* Posted or not: marked by hand per network after publishing the trailer; the date can be corrected */}
          {(() => {
            const setPublished = (
              published: boolean,
              publishedAt: string | undefined,
              networks?: ViralSocialNetwork[]
            ) => {
              const nets = normalizePublishedNetworks(networks);
              const finalPublished = Boolean(published) || nets.length > 0;
              const mark: TrailerPublishedMark = {
                published: finalPublished,
                publishedAt: finalPublished ? publishedAt : undefined,
                publishedNetworks: finalPublished && nets.length > 0 ? nets : [],
                at: Date.now(),
              };
              setPub(mark);
              props.onPublished(mark);
            };
            const togglePublishedNetwork = (net: ViralSocialNetwork) => {
              const current = normalizePublishedNetworks(pub.publishedNetworks);
              const next = current.includes(net)
                ? current.filter((n) => n !== net)
                : normalizePublishedNetworks([...current, net]);
              const isPub = next.length > 0;
              setPublished(isPub, isPub ? pub.publishedAt || new Date().toISOString() : undefined, next);
            };
            // The date field works in the device's own day (YYYY-MM-DD)
            const d = pub.publishedAt ? new Date(pub.publishedAt) : null;
            const dayValue =
              !d || Number.isNaN(d.getTime())
                ? ''
                : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            return (
              <div className="flex items-center justify-between gap-2 pt-1 flex-wrap">
                <span className="text-[11px] font-bold text-slate-300">📣 Estado del tráiler:</span>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {trailerSaved && !needsMount && !coverDirty && (
                    <ViralDownloadedBadge size="sm" title="Guardado en 07_Viral_Clips" />
                  )}
                  {pub.published && (
                    <input
                      type="date"
                      value={dayValue}
                      onChange={(e) => {
                        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(e.target.value);
                        if (!m) return;
                        // Midday of that day here, so the day never slips with the time zone
                        setPublished(
                          true,
                          new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0).toISOString(),
                          pub.publishedNetworks
                        );
                      }}
                      className="bg-slate-950 border border-emerald-500/50 rounded-lg px-1.5 py-1 text-[11px] text-emerald-300 font-mono"
                      title="Fecha de publicación (se puede corregir)"
                    />
                  )}
                  <ViralPublishedNetworkPicker
                    published={pub.published}
                    publishedNetworks={pub.publishedNetworks}
                    onToggleNetwork={togglePublishedNetwork}
                    onClearLegacy={() => setPublished(false, undefined, [])}
                  />
                </div>
              </div>
            );
          })()}
          {!offline && (
            <div className="space-y-1.5">
              <button type="button" onClick={() => setEditTexts((v) => !v)} className="text-[11px] text-amber-300 hover:text-amber-200">
                {editTexts ? 'Ocultar la edición' : '✏️ Editar textos del tráiler'}
              </button>
              {editTexts && (
                <div className="space-y-1.5">
                  <textarea
                    className={`${field} leading-snug text-base sm:text-xs`}
                    rows={4}
                    value={texts.socialCaption}
                    onChange={(e) => {
                      setTexts({ ...texts, socialCaption: e.target.value });
                      setTextsDirty(true);
                    }}
                    placeholder="Descripción (2 o 3 frases; el párrafo final y los hashtags se añaden solos)"
                  />
                  <input
                    className={`${field} text-base sm:text-xs`}
                    value={texts.hashtags}
                    onChange={(e) => {
                      setTexts({ ...texts, hashtags: e.target.value });
                      setTextsDirty(true);
                    }}
                    placeholder="3 hashtags de dos palabras (#NuevaYork #HistoriaReal #RascacielosAntiguos)"
                  />
                  <textarea
                    className={`${field} leading-snug text-base sm:text-xs`}
                    rows={2}
                    value={texts.pinnedComment}
                    onChange={(e) => {
                      setTexts({ ...texts, pinnedComment: e.target.value });
                      setTextsDirty(true);
                    }}
                    placeholder="Comentario fijado: una pregunta fácil de responder"
                  />
                  <button
                    type="button"
                    disabled={!textsDirty || busy}
                    onClick={() => void saveTexts()}
                    className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 disabled:opacity-50"
                  >
                    💾 Guardar textos
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Trailers 3 and 4 are always the same kind; 3 makes its own scenes in Vids (default) or Gemini */}
      {!offline && info && fixedTemplateOf(slot) && (
        <div className="space-y-1.5">
          <p className="text-[11px] text-slate-300">
            <b>🎞️ Plantilla: {TEMPLATE_NAME[fixedTemplateOf(slot) as TrailerTemplate]}.</b>{' '}
            <span className="text-slate-500">
              {slot === 5
                ? timelineFits
                  ? 'La historia por sus fechas: cada año en grande, el contador que corre hasta el año clave, el clímax con su ráfaga corta y «HOY», o el epílogo con su año.'
                  : 'La narración nombra pocas fechas: Gemini completa las que faltan, cada una con su fuente, y se monta cuando las apruebes en el guion.'
                : slot === 3
                ? 'Gemini elige a una persona corriente de la historia y escribe lo que ve con sus ojos; cada escena se crea con la duración justa, se revisa con fotogramas y, si sale mal, se rehace sola (hasta 3 intentos). Si una sigue mal, el tráiler se para y te avisa.'
                : 'Gemini busca el misterio del documental; las pistas van en pantallas negras sobre escenas lentas y oscuras, con un latido que crece, un segundo de silencio y la pregunta sin respuesta.'}
            </span>
          </p>
          {slot === 3 && (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[11px] font-bold text-slate-300">🎥 Escenas en:</span>
              {(['VIDS', 'GEMINI'] as const).map((eng) => (
                <button
                  key={eng}
                  type="button"
                  onClick={() => void saveSettings({ povEngine: eng })}
                  disabled={busy || working}
                  className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold disabled:opacity-50 ${
                    (settings?.povEngine || 'VIDS') === eng ? 'bg-amber-500/20 border-amber-400 text-amber-200' : 'bg-slate-950 border-slate-700 text-slate-400 hover:text-slate-200'
                  }`}
                  title={eng === 'VIDS' ? 'Google Vids: cada escena con la duración exacta que necesita el montaje (3 a 15 s)' : 'Gemini: escenas de 10 s (una frase larga usa dos)'}
                >
                  {eng === 'VIDS' ? 'Google Vids' : 'Gemini'}
                </button>
              ))}
            </div>
          )}
          {slot === 3 && info.povShots && info.povShots.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {info.povShots.map((sh) => (
                <span
                  key={sh.n}
                  title={sh.last || (sh.done ? 'Lista' : 'Pendiente')}
                  className={`px-1.5 py-0.5 rounded border text-[10px] ${
                    sh.done
                      ? 'border-emerald-500/40 text-emerald-200'
                      : sh.attempts >= 3
                        ? 'border-rose-500/50 text-rose-200'
                        : 'border-slate-700 text-slate-400'
                  }`}
                >
                  {sh.done ? (sh.verdict === 'warn' ? '⚠️' : '✅') : sh.attempts >= 3 ? '❌' : '⏳'} {sh.n}
                  {sh.attempts > 1 ? ` (${sh.attempts})` : ''}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
      {/* The template of the next script: the documentary's turn (they alternate), or the one chosen here */}
      {!offline && info && !fixedTemplateOf(slot) && (
        <div className="space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[11px] font-bold text-slate-300">🎞️ Plantilla:</span>
            {/* («Línea del tiempo» has its own trailer: here only where this one already was) */}
            {(['epic', 'timeline'] as const).filter((tpl) => tpl === 'epic' || recipeIsTimeline).map((tpl) => (
              <button
                key={tpl}
                type="button"
                onClick={() => setChosenTemplate(tpl)}
                disabled={Boolean(waitingScriptSince) || busy || working || (tpl === 'timeline' && !timelineFits)}
                className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold disabled:opacity-50 ${
                  nextTemplate === tpl ? 'bg-amber-500/20 border-amber-400 text-amber-200' : 'bg-slate-950 border-slate-700 text-slate-400 hover:text-slate-200'
                }`}
                title={
                  tpl === 'epic'
                    ? 'Pantallas negras, ráfaga de planos y pregunta'
                    : timelineFits
                      ? 'Fechas con su año en grande, contador hasta el año clave, clímax y «HOY» o epílogo con su año'
                      : 'Este documental no tiene fechas suficientes para contarlo por años'
                }
              >
                {tpl === 'epic' ? '💥 Épico' : '⏳ Línea del tiempo'}
              </button>
            ))}
          </div>
          {(() => {
            const other = info.template?.other || null;
            // A trailer that already has its script keeps its template; a new one starts as its slot says
            const own = recipe ? templateOf(recipe) : info.template?.current || '';
            const otherName = other ? `Tráiler ${trailerNumber(other.slot)}${other.title ? ` («${other.title}»)` : ''}` : '';
            return (
              <p className="text-[10px] text-slate-500">
                {own
                  ? `El Tráiler ${trailerNumber(slot)} es ${TEMPLATE_NAME[own]}.${own !== nextTemplate ? ` Para cambiarlo a ${TEMPLATE_NAME[nextTemplate]}, pide otro guion a Gemini.` : ''}`
                  : `El Tráiler ${trailerNumber(slot)} sale ${TEMPLATE_NAME[nextTemplate]}.`}
                {other &&
                  (other.template === nextTemplate
                    ? ` El ${otherName} también es ${TEMPLATE_NAME[other.template]}: Gemini recibe su guion para hacer este distinto (otro título, otro gancho, otras escenas y otra canción).`
                    : ` El ${otherName} es ${TEMPLATE_NAME[other.template]}; Gemini recibe su guion para no repetirlo.`)}
                {recipeIsTimeline && !timelineFits &&
                  ` La «Línea del tiempo» no sirve aquí: la narración solo nombra ${
                    voiceYears && voiceYears.length ? voiceYears.join(', ') : 'ningún año'
                  } y hacen falta al menos ${info.template?.timelineMinYears || 4} fechas distintas (años, días u horas).`}
              </p>
            );
          })()}
        </div>
      )}

      {/* Step 1 (needs the Mac) */}
      {!offline && (
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => void askScript(false)}
          disabled={Boolean(waitingScriptSince) || busy || working}
          className="px-3 py-1.5 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-200 font-bold disabled:opacity-50"
        >
          {waitingScriptSince ? '⏳ Gemini está escribiendo el guion…' : recipe ? '✍️ 1 · Pedir otro guion a Gemini' : '✍️ 1 · Escribir el guion (Gemini)'}
        </button>
        {Boolean(waitingScriptSince) && (
          <button type="button" onClick={() => setWaitingScriptSince(0)} className="text-[11px] text-slate-400 underline hover:text-slate-200">
            Dejar de esperar
          </button>
        )}
        {recipe && (
          <button type="button" onClick={() => setOpen((v) => !v)} className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-200">
            {open ? 'Ocultar el guion' : 'Revisar el guion'}
          </button>
        )}
        {recipe && (
          <span className="text-[11px] text-slate-400">
            {TEMPLATE_NAME[templateOf(recipe)]} · {recipe.lines.reduce((sum, l) => sum + wordsOf(l.text), 0)} palabras · unos{' '}
            {estimateTrailerSec(recipe)} s
          </span>
        )}
      </div>
      )}
      {note && (
        <div
          className={`flex items-start justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${
            note.startsWith('⚠️') ? 'border-rose-500/40 bg-rose-500/10 text-rose-200' : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
          }`}
        >
          <span>{note}</span>
          <button type="button" onClick={() => setNote('')} className="shrink-0 opacity-70 hover:opacity-100" title="Cerrar el aviso">
            ✕
          </button>
        </div>
      )}
      {!offline &&
        recipe &&
        templateOf(recipe) === 'timeline' &&
        (() => {
          // The dates and the climax (every line but the last two) must each be a real date, later than the one
          // before (12/23/2026: a year, a month, a day or a time)
          const problem = trailerTimesProblem(recipe.lines.slice(0, -2).map((l) => l.year));
          return problem ? (
            <p className="text-[11px] text-rose-300">
              ⚠️ {problem} En la «Línea del tiempo» cada fecha debe ser posterior a la anterior: un año (1912), un mes (1912-04),
              un día (1912-04-14) o una hora (1912-04-14 23:40). Corrígelo abajo o pide otro guion
              {timelineFits ? '' : ' en «Épico» (este documental no tiene fechas suficientes)'}.
            </p>
          ) : null;
        })()}
      {/* (Tráileres 3 and 4: their montage always reaches the minute on its own, the estimate is not shown as a warning) */}
      {!offline && recipe && templateOf(recipe) !== 'pov' && templateOf(recipe) !== 'mystery' && estimateTrailerSec(recipe) < TIKTOK_MIN_SEC && (
        <p className="text-[11px] text-amber-300">
          ⚠️ Este guion da menos de 1 minuto, y TikTok solo paga a partir de 1 minuto. La Mac alargará los planos hasta {TIKTOK_MIN_SEC} s,
          pero queda mejor con otra frase o pidiendo otro guion.
        </p>
      )}

      {/* (12/28/2026) What the script has wrong, before anything is made with it */}
      {!offline && recipe && !dirty && (info?.issues || []).length > 0 && (
        <div className="space-y-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5" data-trailer-issues={slot}>
          {(info?.issues || []).map((i, k) => (
            <p key={k} className={`text-[11px] ${i.stops ? 'text-rose-200' : 'text-amber-200'}`}>
              {i.stops ? '⛔' : '⚠️'} {i.text}
            </p>
          ))}
        </div>
      )}
      {!offline && recipe && !recipe.shots?.length && templateOf(recipe) !== 'pov' && (
        <button
          type="button"
          onClick={() => void askScript(true)}
          disabled={busy || Boolean(waitingScriptSince) || Boolean(phase)}
          className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-200 text-[11px] font-bold disabled:opacity-50"
        >
          🎞️ Pedir solo escenas nuevas (el guion se queda igual)
        </button>
      )}
      {/* Its own scenes: how many are in their folder, and what each one that is missing has to show */}
      {!offline && recipe?.shots && recipe.shots.length > 0 && info?.ownScenes && (
        <div className="space-y-1.5 rounded-lg border border-slate-800 bg-black/20 p-2.5" data-trailer-scenes={slot}>
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[11px] font-bold text-slate-300">
              🎞️ Escenas nuevas: {recipe.shots.filter((sh) => !sceneLacks(sh)).length} de {recipe.shots.length} listas
            </span>
            <props.CopyButton
              label="Copiar lo que falta"
              disabled={!recipe.shots.some(sceneLacks)}
              getText={() => {
                return (recipe.shots || [])
                  .filter(sceneLacks)
                  .map((sh) => `Scene ${sh.n}${sh.hasPeople ? ' (people)' : ''}\nImage: ${sh.image}\nMotion: ${sh.motion}`)
                  .join('\n\n');
              }}
            />
          </div>
          <p className="text-[10px] text-slate-400 break-words">
            Cada una se guarda en <b className="text-slate-300">{info.ownScenes.folder || 'la carpeta del documental'}</b> con su número
            (Escena_01.mp4, Escena_02.mp4…).
          </p>
          <div className="flex flex-wrap gap-1">
            {recipe.shots.map((sh) => {
              const lacks = sceneLacks(sh);
              return (
                <span
                  key={sh.n}
                  title={info.ownScenes?.reviews?.[sh.n]?.summary || sh.image}
                  className={`px-1.5 py-0.5 rounded border text-[10px] ${lacks ? 'border-slate-700 text-slate-400' : 'border-emerald-500/40 text-emerald-200'}`}
                >
                  {sceneChanged(sh) ? '✏️' : lacks ? '⏳' : sceneIcon(info.ownScenes?.reviews?.[sh.n])} {sh.n}
                  {sh.hasPeople ? ' 👤' : ''}
                </span>
              );
            })}
          </div>
          <OwnScenesRun
            target={{ docId, slot }}
            recipeVersion={loadedDraftAtRef.current}
            scenes={recipe.shots.map((sh) => sh.n)}
            missing={info.ownScenes.missing.map((m) => m.n)}
            state={info.ownScenes}
            api={api}
            notify={notify}
            reload={load}
          />
        </div>
      )}

      {!offline && info?.checks && <ShortChecks target={{ docId, slot }} state={info.checks} api={api} notify={notify} reload={load} />}

      {/* The script, to review and edit */}
      {recipe && open && (
        <div className="space-y-2.5 border border-slate-800 rounded-xl p-3 bg-black/20">
          <label className="block space-y-1">
            <span className="text-[11px] text-slate-400">Título de la pantalla final</span>
            <input className={`${field} font-bold text-amber-200`} value={recipe.title} onChange={(e) => edit((r) => void (r.title = e.target.value))} />
            {(recipe.titleEn || trailerLang === 'en') && (
              <input
                className={`${field} font-bold text-sky-200 border-sky-800/70`}
                value={recipe.titleEn || ''}
                onChange={(e) => edit((r) => void (r.titleEn = e.target.value || undefined))}
                placeholder="🇺🇸 El título en inglés (el del tráiler en inglés)"
              />
            )}
          </label>
          {recipe.lines.map((line, i) => {
            const timeline = templateOf(recipe) === 'timeline';
            const pov = templateOf(recipe) === 'pov';
            const mystery = templateOf(recipe) === 'mystery';
            const n = recipe.lines.length;
            const last = i === n - 1;
            const question = i === n - 2;
            const climax = timeline && i === n - 3;
            // The closing line is no longer spoken (12/20/2026): the end card already says it in text, so it is not
            // shown as a line to edit
            if (last) {
              return (
                <p key={i} className="text-[11px] text-slate-400">
                  Cierre: la pantalla final muestra en texto «DOCUMENTAL COMPLETO · YA DISPONIBLE» / «FULL DOCUMENTARY · OUT NOW» (sin voz).
                </p>
              );
            }
            const name = mystery
              ? i === 0
                ? 'El enigma'
                : last
                  ? 'Cierre'
                  : question
                    ? 'La pregunta (sin respuesta)'
                    : `Pista ${i}`
              : pov
                ? i === 0
                  ? 'Abres los ojos'
                  : last
                    ? 'Cierre'
                    : question
                      ? 'Pregunta'
                      : `Frase ${i + 1}`
                : timeline
              ? last
                ? 'Cierre'
                : question
                  ? line.year && line.year !== 'HOY' ? 'Epílogo · pregunta' : 'Hoy · pregunta'
                  : climax
                    ? 'Clímax · el año clave'
                    : i === 0
                      ? 'Fecha 1 · el inicio'
                      : `Fecha ${i + 1}`
              : i === 0
                ? 'Gancho'
                : last
                  ? 'Cierre'
                  : question
                    ? 'Pregunta'
                    : `Frase ${i + 1}`;
            const cardIdx = recipe.cards.findIndex((c) => Number(c.afterLine) === i + 1);
            // A date can be taken out while three remain; the climax, «HOY» (or the epilogue) and the closing line always stay
            const removable = timeline ? i < n - 3 && n > 6 : (pov || mystery) ? !last && !question && i > 0 && n > 5 : !last && n > 4;
            return (
              <div key={i} className="space-y-1 border-l-2 border-amber-500/30 pl-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-[11px] font-bold text-amber-300">
                    {timeline && !last && (
                      <input
                        className={`${String(line.year || '').length > 6 ? 'w-[8.5rem]' : 'w-[4.5rem]'} bg-slate-900 border rounded px-1.5 py-0.5 text-xs font-black text-amber-200 text-center ${
                          (() => {
                            const p = parseTrailerTime(line.year);
                            return p && 'error' in p ? 'border-rose-500' : 'border-amber-500/40';
                          })()
                        }`}
                        value={line.year || ''}
                        onChange={(e) =>
                          edit((r) => {
                            r.lines[i].year = e.target.value.toUpperCase().slice(0, 20);
                            // (another date has to be checked again)
                            r.lines[i].dateOk = undefined;
                          })
                        }
                        placeholder={question ? 'HOY' : 'Año'}
                        title={
                          question
                            ? '«HOY» si el documental habla de lo que queda hoy; si no llega al presente, la fecha del epílogo'
                            : 'El año en cifras (antes de Cristo: -480). Para historias de días u horas: 1912-04 (mes), 1912-04-14 (día) o 1912-04-14 23:40 (hora del lugar)'
                        }
                      />
                    )}
                    <span>
                      {i + 1} · {name} <span className="font-normal text-slate-500">({wordsOf(line.text)} palabras)</span>
                    </span>
                  </span>
                  {removable && (
                    <button
                      type="button"
                      className="text-[10px] text-slate-500 hover:text-rose-300"
                      onClick={() =>
                        edit((r) => {
                          r.lines.splice(i, 1);
                          // The cards keep following their lines
                          r.cards = r.cards
                            .filter((c) => Number(c.afterLine) !== i + 1)
                            .map((c) => (Number(c.afterLine) > i + 1 ? { ...c, afterLine: Number(c.afterLine) - 1 } : c));
                        })
                      }
                    >
                      Quitar
                    </button>
                  )}
                </div>
                {/* A date the narration does not name: its source, and that it was checked against it */}
                {timeline && recipe.shots && line.year && (line.dateSource !== undefined || (info?.issues || []).some((x) => x.code === 'fechas' && x.line === i + 1)) && (
                  <div className={`space-y-1 text-[11px] ${line.dateOk === line.year ? 'text-emerald-200' : 'text-amber-200'}`}>
                    <input
                      className={field}
                      value={line.dateSource || ''}
                      onChange={(e) => edit((r) => void Object.assign(r.lines[i], { dateSource: e.target.value, dateOk: undefined }))}
                      placeholder="De dónde sale esta fecha (la narración no la nombra)"
                    />
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        disabled={!line.dateSource?.trim()}
                        checked={line.dateOk === line.year}
                        onChange={(e) => edit((r) => void (r.lines[i].dateOk = e.target.checked ? r.lines[i].year : undefined))}
                      />
                      Fecha revisada con su fuente
                    </label>
                  </div>
                )}
                <textarea
                  className={`${field} leading-snug`}
                  rows={2}
                  value={line.text}
                  onChange={(e) => edit((r) => void (r.lines[i].text = e.target.value))}
                  placeholder="Lo que dice la voz (los números, en letras)"
                />
                {(line.en || trailerLang === 'en') && (
                  <textarea
                    className={`${field} leading-snug border-sky-800/70`}
                    rows={2}
                    value={line.en?.text || ''}
                    onChange={(e) =>
                      edit((r) => {
                        const text = e.target.value;
                        r.lines[i].en = text ? { ...(r.lines[i].en || {}), text } : undefined;
                      })
                    }
                    placeholder="🇺🇸 La misma frase en inglés (la que dice la voz en el tráiler en inglés)"
                  />
                )}
                {!last && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {/* (the sentence with digits, "display", is no longer asked for: since 12/12/2026 the captions show
                        the numbers in words, as they are spoken) */}
                    <input
                      className={`${field} font-mono sm:col-span-2`}
                      value={line.clips.join(', ')}
                      onChange={(e) => edit((r) => void (r.lines[i].clips = numbersOf(e.target.value)))}
                      placeholder={pov ? 'Escenas propias (números de la lista de abajo): la principal y la de continuación' : recipe.shots?.length ? 'Escenas nuevas (números de la lista de abajo), la más fuerte primero' : 'Escenas (números de clip), la más fuerte primero'}
                    />
                  </div>
                )}
                {!last && !question && !timeline && !pov && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-[10px] text-slate-500 shrink-0">{mystery ? 'Pista en pantalla negra después:' : 'Pantalla negra después:'}</span>
                    <input
                      className={`${field} uppercase`}
                      maxLength={28}
                      value={cardIdx >= 0 ? recipe.cards[cardIdx].text : ''}
                      onChange={(e) =>
                        edit((r) => {
                          const k = r.cards.findIndex((c) => Number(c.afterLine) === i + 1);
                          const text = e.target.value.toUpperCase();
                          if (k >= 0) {
                            if (text.trim()) r.cards[k].text = text;
                            else r.cards.splice(k, 1);
                          } else if (text.trim()) r.cards.push({ afterLine: i + 1, text });
                        })
                      }
                      placeholder="(ninguna)"
                    />
                    {trailerLang === 'en' && cardIdx >= 0 && (
                      <input
                        className={`${field} uppercase border-sky-800/70`}
                        maxLength={28}
                        value={recipe.cards[cardIdx].textEn || ''}
                        onChange={(e) =>
                          edit((r) => {
                            const k = r.cards.findIndex((c) => Number(c.afterLine) === i + 1);
                            if (k >= 0) r.cards[k].textEn = e.target.value.toUpperCase() || undefined;
                          })
                        }
                        placeholder="🇺🇸 En inglés"
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {templateOf(recipe) === 'timeline' ? (
            <button
              type="button"
              className="text-[11px] text-amber-300 hover:text-amber-200"
              onClick={() =>
                edit((r) => {
                  // A new date goes right before the climax
                  r.lines.splice(Math.max(1, r.lines.length - 3), 0, { text: '', clips: [], year: '' });
                })
              }
            >
              ＋ Añadir una fecha antes del clímax
            </button>
          ) : (
            <button
              type="button"
              className="text-[11px] text-amber-300 hover:text-amber-200"
              onClick={() =>
                edit((r) => {
                  // A new line goes before the question; the cards after it move with their lines
                  const at = Math.max(1, r.lines.length - 2);
                  r.lines.splice(at, 0, { text: '', clips: [] });
                  r.cards = r.cards.map((c) => (Number(c.afterLine) > at ? { ...c, afterLine: Number(c.afterLine) + 1 } : c));
                })
              }
            >
              ＋ Añadir una frase antes de la pregunta
            </button>
          )}
          {templateOf(recipe) === 'timeline' && (
            <label className="block space-y-1">
              <span className="text-[11px] text-slate-400">Carrera de años: escenas mientras el contador corre hasta el año clave (9 o 10)</span>
              <input
                className={`${field} font-mono`}
                value={(recipe.rush || []).join(', ')}
                onChange={(e) => edit((r) => void (r.rush = numbersOf(e.target.value)))}
              />
            </label>
          )}
          {recipe.shots && recipe.shots.length > 0 && (
            <div className="space-y-1.5 border border-slate-800 rounded-lg p-2">
              <span className="block text-[11px] text-slate-400">
                Escenas nuevas ({recipe.shots.length}): primer fotograma y lo que pasa, en inglés. Los números de las frases y de la ráfaga son los de aquí.
              </span>
              {recipe.shots.map((sh, k) => (
                <div key={sh.n} className="grid grid-cols-1 sm:grid-cols-2 gap-1 border-l-2 border-sky-500/30 pl-2">
                  <span className="sm:col-span-2 text-[10px] font-bold text-sky-300 flex items-center gap-2">
                    Escena {sh.n}
                    <label className="font-normal text-slate-400 flex items-center gap-1">
                      <input type="checkbox" checked={sh.hasPeople} onChange={(e) => edit((r) => void (r.shots![k].hasPeople = e.target.checked))} /> con personas
                    </label>
                    {sceneChanged(sh) && !(info?.ownScenes?.missing || []).some((m) => m.n === sh.n) && (
                      <button type="button" className="font-normal text-amber-300 underline" onClick={() => edit((r) => void (r.shots![k].sceneOk = true))}>
                        ✏️ Cambiada: hay que hacerla otra vez. ¿La que hay sigue valiendo?
                      </button>
                    )}
                  </span>
                  <textarea className={`${field} leading-snug`} rows={2} value={sh.image} onChange={(e) => edit((r) => void Object.assign(r.shots![k], { image: e.target.value, sceneOk: undefined }))} />
                  <textarea className={`${field} leading-snug`} rows={2} value={sh.motion} onChange={(e) => edit((r) => void Object.assign(r.shots![k], { motion: e.target.value, sceneOk: undefined }))} />
                </div>
              ))}
            </div>
          )}
          {templateOf(recipe) === 'pov' && recipe.pov && (
            <div className="space-y-1.5 border border-slate-800 rounded-lg p-2">
              <label className="block space-y-1">
                <span className="text-[11px] text-slate-400">Quién eres (la persona cuyos ojos son la cámara)</span>
                <input className={field} value={recipe.pov.person} onChange={(e) => edit((r) => void (r.pov!.person = e.target.value))} />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] text-slate-400">Cómo se ve a sí misma (manos, ropa, lo que lleva; en inglés, para Vids y Gemini)</span>
                <textarea className={`${field} leading-snug`} rows={2} value={recipe.pov.sheet} onChange={(e) => edit((r) => void (r.pov!.sheet = e.target.value))} />
              </label>
              <span className="block text-[11px] text-slate-400">
                Escenas propias ({(recipe.pov.shots || []).length}): primer fotograma y lo que pasa, en inglés. Solo se crean las que usa el montaje.
              </span>
              {(recipe.pov.shots || []).map((sh, k) => (
                <div key={sh.n} className="grid grid-cols-1 sm:grid-cols-2 gap-1 border-l-2 border-sky-500/30 pl-2">
                  <span className="sm:col-span-2 text-[10px] font-bold text-sky-300">Escena {sh.n}</span>
                  <textarea className={`${field} leading-snug`} rows={2} value={sh.image} onChange={(e) => edit((r) => void (r.pov!.shots[k].image = e.target.value))} />
                  <textarea className={`${field} leading-snug`} rows={2} value={sh.motion} onChange={(e) => edit((r) => void (r.pov!.shots[k].motion = e.target.value))} />
                </div>
              ))}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            {templateOf(recipe) !== 'pov' && templateOf(recipe) !== 'mystery' && (
            <label className="block space-y-1">
              <span className="text-[11px] text-slate-400">
                {templateOf(recipe) === 'timeline' ? 'Ráfaga después del clímax (6 escenas)' : 'Ráfaga del clímax (12 a 14 escenas)'}
              </span>
              <input className={`${field} font-mono`} value={recipe.burst.join(', ')} onChange={(e) => edit((r) => void (r.burst = numbersOf(e.target.value)))} />
            </label>
            )}
            <label className="block space-y-1">
              <span className="text-[11px] text-slate-400">Escena de la pantalla final (la primera que esté en la Mac)</span>
              <input className={`${field} font-mono`} value={recipe.hero.join(', ')} onChange={(e) => edit((r) => void (r.hero = numbersOf(e.target.value)))} />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-[11px] text-slate-400">Orden de la canción (en inglés)</span>
            <textarea className={`${field} leading-snug`} rows={3} value={recipe.musicPrompt || ''} onChange={(e) => edit((r) => void (r.musicPrompt = e.target.value))} />
          </label>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              disabled={!dirty || busy}
              onClick={() => void saveScript().then((ok) => ok && notify('💾 Guion del tráiler guardado.'))}
              className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 disabled:opacity-50"
            >
              💾 Guardar cambios
            </button>
            <span className="text-[10px] text-slate-500">
              Las palabras de la familia de «muerte» o «asesino» se sustituyen solas al guardar. Las imágenes fijas se usan solo si a una
              frase no le quedan escenas con movimiento.
            </span>
          </div>
        </div>
      )}

      {/* Step 2 */}
      {recipe && (
        <div className="space-y-2">
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={previewTrailer}
              disabled={working || busy || savingToFolder || Boolean(waitingScriptSince)}
              className="px-3 py-1.5 rounded-lg bg-sky-500/20 border border-sky-400/60 text-sky-100 font-black disabled:opacity-50"
              title="Monta el tráiler para verlo aquí, sin guardarlo todavía"
            >
              {working && lastActionRef.current === 'preview' ? '⏳ Preparando la vista previa…' : '👁 2 · Vista previa'}
            </button>
            <button
              type="button"
              onClick={saveTrailer}
              disabled={working || busy || savingToFolder || Boolean(waitingScriptSince)}
              className="px-3 py-1.5 rounded-lg bg-amber-500 text-black font-black disabled:opacity-50"
              title="Renderiza lo que haya cambiado y guarda el tráiler en 07_Viral_Clips (como «Guardar Clip»)"
            >
              {(working && lastActionRef.current === 'save') || savingToFolder ? '⏳ Guardando el tráiler…' : '💾 3 · Guardar el tráiler'}
            </button>
            {info?.song && !working && (
              <button
                type="button"
                onClick={() => {
                  if (window.confirm(`Se pedirá a ${musicEngineName(songEngine)} una canción nueva para este tráiler (gasta créditos). ¿Seguir?`)) void createTrailer(true, false);
                }}
                disabled={busy || Boolean(waitingScriptSince)}
                className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 disabled:opacity-50"
              >
                🎵 Con otra canción
              </button>
            )}
            {info?.song ? (
              <span className="text-[11px] text-slate-400">Canción: {info.song}</span>
            ) : (
              <span className="text-[11px] text-slate-400">
                La canción se pide a {musicEngineName(songEngine)} en la primera vista previa (desde el iPhone, la pide Huellas Master abierto en Chrome de la Mac).
              </span>
            )}
            <MusicEnginePicker value={songEngine} onChange={setSongEngine} disabled={working || busy} />
            {settings && !offline && (
              <span className="flex items-center gap-1 text-[11px]">
                <span className="font-bold text-amber-200">🌐</span>
                {VIRAL_LANGS.map((l) => (
                  <button
                    key={l}
                    type="button"
                    disabled={working}
                    onClick={() => void saveSettings({ lang: l })}
                    className={`px-2 py-0.5 rounded font-bold disabled:opacity-50 ${
                      trailerLang === l ? 'bg-amber-400 text-black' : 'bg-slate-900 border border-slate-700 text-slate-300'
                    }`}
                    title="Idioma del tráiler: voz, subtítulos, carteles, título y textos de publicación (se ve en la próxima vista previa)"
                  >
                    {VIRAL_LANG_FLAG[l]} {VIRAL_LANG_LABEL[l]}
                  </button>
                ))}
                {trailer && viralLangOf(trailer.lang) !== trailerLang && (
                  <span className="text-amber-300">(la vista previa está en {viralLangOf(trailer.lang) === 'en' ? 'inglés' : 'español'}: pulsa «Vista previa» para verlo así)</span>
                )}
              </span>
            )}
            {settings && !offline && trailerLang === 'en' && recipe && recipe.lines.some((l: any) => !l?.en?.text) && (
              <span className="text-[11px] text-amber-300">
                ⚠️ Este guion no trae la versión en inglés: pídelo de nuevo a Gemini (ahora lo devuelve en los dos idiomas).
              </span>
            )}
            {settings &&
              !offline &&
              trailerLang === 'en' &&
              recipe &&
              !recipe.lines.some((l: any) => !l?.en?.text) &&
              (!String(recipe.titleEn || '').trim() ||
                (templateOf(recipe) !== 'timeline' && recipe.cards.some((c) => String(c.text || '').trim() && !String(c.textEn || '').trim()))) && (
                <span className="text-[11px] text-amber-300">
                  ⚠️ Falta en inglés {!String(recipe.titleEn || '').trim() ? 'el título' : 'alguna pantalla negra'}: escríbelo en el guion (abajo, en azul) antes de la vista previa.
                </span>
              )}
            {settings && !offline && (
              <label
                className="flex items-center gap-1.5 text-[11px] font-bold text-amber-200 cursor-pointer"
                title="Se aplica en la próxima vista previa o al guardar"
              >
                <input
                  type="checkbox"
                  checked={captionsOnShown}
                  disabled={working}
                  onChange={(e) => setCaptionsPick(e.target.checked)}
                  className="accent-amber-400"
                />
                💬 Subtítulos
                {captionsDirty && trailer && (
                  <>
                    <span className="font-normal text-amber-300">(se aplica en la próxima vista previa o al guardar)</span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        setCaptionsPick(null);
                      }}
                      className="font-normal text-slate-400 hover:text-slate-200"
                    >
                      Descartar
                    </button>
                  </>
                )}
              </label>
            )}
          </div>
          {working && (
            <div className="space-y-1.5">
              <div className={`flex items-center gap-1.5 flex-wrap ${coverJob ? 'hidden' : ''}`}>
                {steps.map((s) => (
                  <span
                    key={s.key}
                    className={`px-2 py-0.5 rounded-full border text-[10px] ${
                      s.state === 'now'
                        ? 'border-amber-400 text-amber-200 bg-amber-500/15'
                        : s.state === 'done'
                          ? 'border-emerald-600/50 text-emerald-300'
                          : 'border-slate-700 text-slate-500'
                    }`}
                  >
                    {s.state === 'done' ? '✓ ' : s.state === 'now' ? '● ' : ''}
                    {s.label}
                  </span>
                ))}
              </div>
              {stepLabel && <p className="text-[11px] text-amber-200">{stepLabel}</p>}
              {jobRunning && !coverJob && !job?.exported && (
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      const r = await fetch(api('/api/viral-clips/trailer/stop'), {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ docId, slot }),
                      });
                      const data = r.ok ? await r.json() : null;
                      if (!data?.ok) throw new Error(data?.error || `HTTP ${r.status}`);
                      if (data.tooLate) return notify(`ℹ️ El Tráiler ${trailerNumber(slot)} ya estaba montado: solo falta guardarlo.`);
                      notify(
                        slot === 3
                          ? '⏹️ Parando el Tráiler 3: las escenas ya hechas se guardan y se usan la próxima vez.'
                          : `⏹️ Parando el Tráiler ${trailerNumber(slot)}: el que ya tenías se queda como estaba.`
                      );
                    } catch (e: any) {
                      notify(`⚠️ No se pudo parar el Tráiler ${trailerNumber(slot)}: ${e?.message || e}`);
                    }
                  }}
                  className="px-2.5 py-1 rounded-lg bg-rose-500/15 border border-rose-500/40 text-rose-200 text-[11px] font-bold"
                >
                  ⏹️ Parar
                </button>
              )}
              {jobRunning && (
                <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                  <div className="h-full bg-amber-400 transition-all" style={{ width: `${Math.max(2, Math.min(100, Number(job?.pct) || 0))}%` }} />
                </div>
              )}
            </div>
          )}
          {job?.status === 'error' && !working && (
            <p className="text-[11px] text-rose-300">
              {job.error === 'Parado.' ? 'Lo paraste antes de terminar.' : `El último intento falló: ${String(job.error || '').slice(0, 260)}`}
            </p>
          )}
        </div>
      )}

      {/* The finished trailer */}
      {trailer && (
        <div className="flex gap-3 flex-wrap items-start">
          <video
            key={`${String(trailer.fileName)}${trailer.lightUrl ? '-ligero' : ''}`}
            data-trailer-video={slot}
            controls
            playsInline
            preload="metadata"
            // The light copy: the trailer itself weighs more than the tunnel carries to an iPhone
            src={media(String(trailer.lightUrl || trailer.url || ''))}
            className="w-40 rounded-xl border border-slate-800 bg-black"
            style={{ aspectRatio: '9 / 16' }}
          />
          <div className="space-y-1.5 min-w-[180px] max-w-sm">
            <p className="font-bold text-amber-200">{String(trailer.mountedTitle || trailer.recipe?.title || '')}</p>
            <p className="text-[11px] text-slate-400">
              {TEMPLATE_NAME[templateOf(trailer.recipe)]} · {Math.round(Number(trailer.durationSec) || 0)} s ·{' '}
              {trailer.music === 'provisional' ? 'música provisional (sin canción)' : 'con canción propia'}
              {Number.isFinite(Number(trailer.loudnessLufs)) ? ` · ${Number(trailer.loudnessLufs).toFixed(0)} LUFS` : ''}
            </p>
            {Number(trailer.musicFit?.impact?.trailerSec) > 0 && (
              <p className="text-[11px] text-slate-400">
                El clímax cae en el segundo {Number(trailer.musicFit.impact.trailerSec).toFixed(1)}, sobre el golpe de la canción.
              </p>
            )}
            {Number(trailer.durationSec) > 0 && Number(trailer.durationSec) < 60 && (
              <p className="text-[11px] text-amber-300">
                ⚠️ Dura menos de 1 minuto: TikTok no lo paga. Pulsa «Vista previa» y la Mac lo alargará hasta {TIKTOK_MIN_SEC} s.
              </p>
            )}
            {trailerSaved && !needsMount && !coverDirty ? (
              <p className="text-[11px] text-emerald-300">
                ✅ Guardado en 07_Viral_Clips{trailer.savedInDocFolder ? `: ${String(trailer.savedInDocFolder).split('/').pop()}` : ''}
              </p>
            ) : (
              <p className="text-[11px] text-sky-200">
                👁 Esta es la vista previa: todavía no está guardada. Pulsa «Guardar el tráiler» para dejarlo en 07_Viral_Clips
                {needsMount || coverDirty ? ' (se renderiza con los cambios de abajo o de arriba)' : ''}.
              </p>
            )}
            {scriptNewerThanTrailer && <p className="text-[11px] text-amber-300">El guion cambió después de esta vista previa: pulsa «Vista previa» para verlo.</p>}
          </div>
          {!offline && (
            <div className="flex-1 min-w-[320px] space-y-2">
              <p className="font-bold text-amber-200">🖼️ Portada (último fotograma)</p>
              {coverOpen && (
                <div className="space-y-2">
                  <p className="text-[11px] text-slate-400">
                    Elige el fotograma de la portada, como en los Viral Clips: se aplica en la próxima «Vista previa» o al pulsar «Guardar
                    el tráiler», y se mantiene en los montajes siguientes.
                  </p>
                  {coverLoading && (
                    <p className="text-[11px] text-amber-200">
                      {coverAll ? 'Preparando un fotograma de cada escena del documental (la primera vez tarda alrededor de un minuto)…' : 'Preparando los fotogramas…'}
                    </p>
                  )}
                  {coverCands?.needsMontage && (
                    <p className="text-[11px] text-amber-300">Este tráiler se montó antes de poder elegir portada: pulsa «Vista previa» una vez.</p>
                  )}
                  {coverCands &&
                    coverCands.candidates.length > 0 &&
                    (() => {
                      // The Viral Clips picker, keyed by the second of the trailer where each shot is; ★ = the automatic one
                      const best = coverCands.candidates.find((c) => c.role === 'end')?.trailerSec ?? null;
                      const pickSec = coverPickSec;
                      const dirty = coverDirty;
                      return (
                        <>
                          {/* As wide as in Viral Clips: in this wide panel the frames would come out huge */}
                          <div className="max-w-2xl">
                          <ViralCoverPicker
                            candidates={coverCands.candidates.map((c) => {
                              // The picked frame is shown with its framing as moved by hand
                              const moved = coverFrame && coverFrame.sec === c.trailerSec && coverPick?.sec === c.trailerSec && coverPick?.focusX !== undefined ? coverFrame : null;
                              return {
                                clipSec: c.trailerSec,
                                score: 0,
                                faces: moved ? moved.faces : Array.isArray(c.faces) ? c.faces : [],
                                thumb: media(moved ? moved.url : c.url),
                                label: `escena ${c.clip}`,
                              };
                            })}
                            middleWhenFaceAbove
                            bestClipSec={best}
                            chosenClipSec={pickSec}
                            onChoose={(sec) => setCoverPick({ sec })}
                            gridMaxHeightPx={coverCands.all ? 420 : undefined}
                            extra={(() => {
                              const picked = pickSec !== undefined ? coverCands.candidates.find((c) => c.trailerSec === pickSec) || null : null;
                              const savedHere = Boolean(picked && coverCands.chosen && coverCands.chosen.clip === picked.clip && (!coverPick || coverPick.sec === pickSec));
                              const fx = picked
                                ? coverPick?.sec === pickSec && coverPick?.focusX !== undefined
                                  ? coverPick.focusX
                                  : savedHere && coverCands.chosen?.focusX !== undefined
                                    ? coverCands.chosen.focusX
                                    : Number.isFinite(Number(picked.focusX))
                                      ? Number(picked.focusX)
                                      : 0.5
                                : 0.5;
                              return (
                                <div className="space-y-1.5 pt-1">
                                  {picked ? (
                                    <label className="flex items-center gap-2 text-[11px] text-slate-300">
                                      <span className="shrink-0">Encuadre ◀</span>
                                      <input
                                        type="range"
                                        min={0}
                                        max={1}
                                        step={0.02}
                                        value={fx}
                                        disabled={working}
                                        onChange={(e) => setCoverPick({ sec: pickSec, focusX: Number(e.target.value) })}
                                        className="flex-1 accent-amber-400"
                                        aria-label="Mover el encuadre de la portada a la izquierda o a la derecha"
                                      />
                                      <span className="shrink-0">▶</span>
                                    </label>
                                  ) : (
                                    <p className="text-[11px] text-slate-500">Elige un fotograma para poder mover su encuadre a la izquierda o a la derecha.</p>
                                  )}
                                  {!coverCands.all && (
                                    <button
                                      type="button"
                                      disabled={coverLoading || working}
                                      onClick={() => {
                                        setCoverAll(true);
                                        setCoverCands(null);
                                      }}
                                      className="text-[11px] text-amber-300 hover:text-amber-200 disabled:opacity-50 cursor-pointer"
                                    >
                                      ＋ Ver todas las escenas del documental
                                    </button>
                                  )}
                                </div>
                              );
                            })()}
                            titleLines={coverCands.titleLines}
                            titleTopPct={coverCands.titleTopPct}
                            loading={coverLoading}
                            docStyle={coverCands.docStyle}
                            logoXPct={coverCands.logo?.xPct}
                            logoYPct={coverCands.logo?.yPct}
                            logo={coverCands.logo ? { url: media(coverCands.logo.url), wPct: coverCands.logo.wPct, opacity: coverCands.logo.opacity } : null}
                          />
                          </div>
                          <div className="flex items-center gap-2 flex-wrap">
                            {dirty && !working && (
                              <button type="button" onClick={() => setCoverPick(null)} className="text-[11px] text-slate-400 hover:text-slate-200">
                                Descartar
                              </button>
                            )}
                            <span className="text-[11px] text-slate-400">
                              {phase === 'cover'
                                ? '⏳ Poniendo la portada…'
                                : dirty
                                  ? 'Portada nueva elegida: se pone con «Vista previa» o al pulsar «Guardar el tráiler» (arriba).'
                                  : `Portada actual: ${coverCands.chosen ? `escena ${coverCands.chosen.clip}` : 'la automática (la última escena, oscurecida)'}.`}
                            </span>
                          </div>
                          {trailer.coverUrl && (
                            <div className="flex items-start gap-2">
                              <img
                                src={media(String(trailer.coverUrl))}
                                alt="Portada guardada"
                                className="w-16 rounded border border-slate-700 bg-black"
                                style={{ aspectRatio: '9 / 16' }}
                              />
                              <p className="text-[10px] text-slate-500">Así quedó el último fotograma de la vista previa.</p>
                            </div>
                          )}
                        </>
                      );
                    })()}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
