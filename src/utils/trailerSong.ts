import { getMediaBridgeSnapshot, getOrderedMediaBridgeBases, isLocalMediaRuntimeOrigin } from './mediaBridge';
import type { MusicEngine } from '../types';
import { flowMusicPrompt, requestSong } from './musicEngine';

/**
 * The trailer's song, shared by the trailer panel (a page with the Chrome extension asks for it itself) and the
 * Mac's relay (TrailerSongRelay: a page without the extension, the iPhone, leaves the order on the Mac, and the
 * Huellas page open in the Mac's Chrome asks for it; 12/10/2026). Both send exactly the same order, to Flow Music
 * or to Suno (utils/musicEngine.ts).
 */

/** The track number that marks a song order as the trailer's (no documentary has that many songs). */
export const TRAILER_SONG_TRACK = 971;
/** The song is asked a little longer than the trailer: the Mac fits it to the montage. */
const TRAILER_SONG_LENGTH = '1:30';

/** The song's style text for a trailer script: its own music order, without hits (the trailer's effects are the hits). */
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

/**
 * Asks for the trailer's song through the extension (this page must have it) and waits for its audio (a data: URL).
 * Rejects with the reason in words. The caller makes sure no other trailer song is under way on this page (they all
 * come back under TRAILER_SONG_TRACK).
 */
export function requestTrailerSong(engine: MusicEngine, styles: string, songTitle: string, onNote?: (text: string) => void): Promise<string> {
  return requestSong(
    {
      action: 'SEND_PROMPT',
      engine,
      prompt: flowMusicPrompt(styles, TRAILER_SONG_LENGTH),
      stylePrompt: /no vocals/i.test(styles) ? styles : `${styles}, 100% instrumental, no vocals`,
      lyricsPrompt: '',
      durationLabel: TRAILER_SONG_LENGTH,
      songTitle,
      reuseExistingTitleMatch: false,
      trackNumber: TRAILER_SONG_TRACK,
      trackTitle: 'Tráiler',
      autoSubmit: true,
      focusTab: true,
    },
    onNote
  );
}

/** Where the Mac's server is, from any page (the Mac's own: ''). */
export function trailerSongServerApi(pathname: string): string {
  if (typeof window === 'undefined' || isLocalMediaRuntimeOrigin()) return pathname;
  const origin = String(getMediaBridgeSnapshot().activeOrigin || getOrderedMediaBridgeBases()[0] || '').replace(/\/+$/, '');
  return `${origin && origin !== window.location.origin ? origin : ''}${pathname}`;
}
