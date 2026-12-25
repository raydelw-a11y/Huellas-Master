import type { MusicEngine, SunoTrack } from '../types';
import { sendCommandToWebBridge, type WebBridgeCommandPayload } from './webStudioBridge';

/**
 * Who makes the music (the user's decision, 12/24/2026): Flow Music for everything new (the songs of Etapa 8, the
 * trailers' and the gancho's), and Suno as the second option. When Flow Music fails, Suno is offered: a song never goes
 * there by itself, because it spends that plan's credits.
 */
export const DEFAULT_MUSIC_ENGINE: MusicEngine = 'FLOWMUSIC';
export const musicEngineName = (engine: MusicEngine): string => (engine === 'SUNO' ? 'Suno' : 'Flow Music');
export const SUNO_OFFER = 'Para hacerla con Suno, la segunda opción, elígelo en el selector y vuelve a pedirla.';

/**
 * The engine of a documentary's songs: the one picked for it; without one, the engine that made the songs it already has
 * (a soundtrack left halfway is finished with the same sound); and Flow Music when it has none yet.
 */
export function docMusicEngine(doc: { musicEngine?: MusicEngine; sunoTracks?: SunoTrack[] } | null | undefined): MusicEngine {
  const lastMade = [...(doc?.sunoTracks || [])].reverse().find((t) => t.musicEngine);
  return doc?.musicEngine || lastMade?.musicEngine || DEFAULT_MUSIC_ENGINE;
}

/**
 * Flow Music takes the whole order in one text (Suno has a field for each thing), so the length and the end go
 * inside it, written as in Etapa 8: those songs come out within a few seconds of the length asked.
 */
export function flowMusicPrompt(styles: string, durationLabel: string): string {
  return `${styles.trim()}, target duration ${durationLabel}, 100% instrumental, strictly no vocals, no singing, no spoken words\n\n[Instrumental]\n[End - ${durationLabel}]`;
}

/** Flow Music gives up by itself after 9 minutes, plus what it takes to open */
export const SONG_WAIT_MS = 12 * 60 * 1000;

/**
 * Asks for a song through the extension and waits for its audio (a data: URL). Rejects with the reason in words, and with
 * the offer of Suno when it was Flow Music's. The caller makes sure no other song with the same track number is under way
 * on this page. (Both engines' orders travel under the service name 'SUNO'; `engine` says which one makes it.)
 */
export function requestSong(
  order: WebBridgeCommandPayload & { engine: MusicEngine; trackNumber: number },
  onNote?: (text: string) => void
): Promise<string> {
  const name = musicEngineName(order.engine);
  return new Promise<string>((resolve, reject) => {
    let finished = false;
    const finish = (fn: () => void) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      fn();
    };
    const fail = (why: string) => finish(() => reject(order.engine === 'FLOWMUSIC' ? `${why} ${SUNO_OFFER}` : why));
    const timer = window.setTimeout(() => fail(`${name} no entregó la canción en ${SONG_WAIT_MS / 60000} minutos.`), SONG_WAIT_MS);
    const onMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || msg.source !== 'HUELLAS_EXTENSION') return;
      const mine = Number(msg.trackNumber) === order.trackNumber;
      if (msg.type === 'SUNO_AUDIO_CAPTURED') {
        if (!mine || msg.fromPassiveScan) return;
        const dataUrl = String(msg.audioDataUrl || '');
        if (/^data:audio\//i.test(dataUrl)) finish(() => resolve(dataUrl));
        else fail(`${name} creó la canción, pero su audio llegó vacío.`);
      } else if (msg.type === 'BRIDGE_STATUS' && msg.service === 'SUNO') {
        // An error with no track number, while this song is the one awaited, is about it (no tab, bridge error)
        const untagged = msg.trackNumber === undefined || msg.trackNumber === null;
        if (msg.status === 'ERROR' && (mine || untagged)) {
          fail(String(msg.message || `${name} no pudo crear la canción.`).replace(/^\s*(⚠️|🛑)\s*/u, ''));
        } else if (mine && msg.message) {
          onNote?.(String(msg.message));
        }
      }
    };
    window.addEventListener('message', onMessage);
    sendCommandToWebBridge('SUNO', order);
  });
}
