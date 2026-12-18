import { getMediaBridgeSnapshot, getOrderedMediaBridgeBases, isLocalMediaRuntimeOrigin } from './mediaBridge';
import { sendCommandToWebBridge } from './webStudioBridge';

/**
 * The trailer's song from Suno, shared by the trailer panel (a page with the Chrome extension asks it itself) and the
 * Mac's relay (TrailerSongRelay: a page without the extension, the iPhone, leaves the order on the Mac, and the
 * Huellas page open in the Mac's Chrome asks Suno for it; 12/10/2026). Both send exactly the same order.
 */

/** The track number that marks a Suno order as the trailer's song (no documentary has that many songs). */
export const TRAILER_SONG_TRACK = 971;
export const TRAILER_SONG_WAIT_MS = 10 * 60 * 1000;

/** Suno's style text for a trailer script: its own music order, without hits (the trailer's effects are the hits). */
export function trailerSongStyles(recipe: { musicPrompt?: string; template?: string } | null | undefined): string {
  // The song carries no hits of its own: its booms landed off the cuts (Suno keeps no strict beat), so the
  // trailer's own effects are the only hits. Older scripts asked for war drums: the request says no to them
  const NO_HITS = 'no drums, no percussion, no booms, no hits';
  const asked =
    String(recipe?.musicPrompt || '').trim() ||
    (recipe?.template === 'timeline'
      ? 'Cinematic documentary trailer score, instrumental, no vocals, 100 BPM, soft sparse opening over a ticking clock pulse, steady build, long riser from 0:38, one huge orchestral swell of strings, brass and choir peaking at 0:50, calm melancholic ending'
      : recipe?.template === 'mystery'
        ? 'Dark ambient mystery score, instrumental, no vocals, no rhythm, no clear melody, deep sustained drones, distant eerie textures, very slow growing tension, low unresolved final chord'
        : recipe?.template === 'pov'
          ? 'Intimate cinematic score, instrumental, no vocals, starts almost silent with one sustained low note and breath-like textures, grows slowly into tension, ends suspended'
          : 'Epic cinematic trailer score, instrumental, no vocals, 100 BPM, tense sparse intro, strings, brass and choir rising to a huge climax, ending on a long sustained chord');
  return /no drums/i.test(asked)
    ? asked
    : `${asked.replace(/[.\s]+$/, '').replace(/,?\s*(and\s+)?(war\s+)?drums?\b/gi, '').replace(/\b(massive|huge|one)?\s*(brass and )?(percussion|drum)\s+hits?\b/gi, 'sustained chord')}. ${NO_HITS}`;
}

/** A name of its own each time: the extension picks the two new versions by it. */
export function trailerSongTitle(docTitle: string, slot: number): string {
  const safeName = String(docTitle || 'Documental')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return `Trailer${slot > 1 ? String(slot) : ''}_${safeName}_${String(Date.now()).slice(-6)}`;
}

/** Sends the order to Suno through the extension (this page must have it). */
export function sendTrailerSongOrder(styles: string, songTitle: string): void {
  sendCommandToWebBridge('SUNO', {
    action: 'SEND_PROMPT',
    engine: 'SUNO',
    prompt: styles,
    stylePrompt: /no vocals/i.test(styles) ? styles : `${styles}, 100% instrumental, no vocals`,
    lyricsPrompt: '',
    durationLabel: '1:30',
    songTitle,
    reuseExistingTitleMatch: false,
    trackNumber: TRAILER_SONG_TRACK,
    trackTitle: 'Tráiler',
    autoSubmit: true,
    focusTab: true,
  } as any);
}

/**
 * Asks Suno for the song and waits for its audio (a data: URL). Rejects with the reason in words. The caller makes
 * sure no other trailer song is under way on this page (they all come back under TRAILER_SONG_TRACK).
 */
export function requestTrailerSongFromSuno(styles: string, songTitle: string, onNote?: (text: string) => void): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let finished = false;
    const finish = (fn: () => void) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      fn();
    };
    const timer = window.setTimeout(() => finish(() => reject('Suno no entregó la canción en 10 minutos.')), TRAILER_SONG_WAIT_MS);
    const onMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || msg.source !== 'HUELLAS_EXTENSION') return;
      const mine = Number(msg.trackNumber) === TRAILER_SONG_TRACK;
      if (msg.type === 'SUNO_AUDIO_CAPTURED') {
        if (!mine || msg.fromPassiveScan) return;
        const dataUrl = String(msg.audioDataUrl || '');
        if (/^data:audio\//i.test(dataUrl)) finish(() => resolve(dataUrl));
        else finish(() => reject('Suno creó la canción, pero su audio llegó vacío.'));
      } else if (msg.type === 'BRIDGE_STATUS' && msg.service === 'SUNO') {
        // An error with no track number, while this song is the one awaited, is about it (no Suno tab, bridge error)
        const untagged = msg.trackNumber === undefined || msg.trackNumber === null;
        if (msg.status === 'ERROR' && (mine || untagged)) finish(() => reject(String(msg.message || 'Suno no pudo crear la canción.')));
        else if (mine && msg.message) onNote?.(String(msg.message));
      }
    };
    window.addEventListener('message', onMessage);
    sendTrailerSongOrder(styles, songTitle);
  });
}

/** Where the Mac's server is, from any page (the Mac's own: ''). */
export function trailerSongServerApi(pathname: string): string {
  if (typeof window === 'undefined' || isLocalMediaRuntimeOrigin()) return pathname;
  const origin = String(getMediaBridgeSnapshot().activeOrigin || getOrderedMediaBridgeBases()[0] || '').replace(/\/+$/, '');
  return `${origin && origin !== window.location.origin ? origin : ''}${pathname}`;
}
