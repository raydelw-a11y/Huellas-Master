import type { MusicEngine, SunoTrack } from '../types';
import { sendCommandToWebBridge, type WebBridgeCommandPayload } from './webStudioBridge';

/**
 * Who makes the music (the user's decision, 12/28/2026: "Suno>largo>corto"): Suno for everything new (Etapa 8,
 * trailers and gancho), and Flow Music as the backup option with the long prompt. When Suno fails, Flow Music is
 * offered: a song never jumps from one engine to the other by itself.
 */
export const DEFAULT_MUSIC_ENGINE: MusicEngine = 'SUNO';
export const resolveMusicEngine = (raw: unknown): MusicEngine =>
  String(raw || '').toUpperCase() === 'FLOWMUSIC' ? 'FLOWMUSIC' : DEFAULT_MUSIC_ENGINE;
export const musicEngineName = (engine: MusicEngine): string => (engine === 'SUNO' ? 'Suno' : 'Flow Music');
export const FLOW_MUSIC_OFFER = 'Para hacerla con Flow Music, la opción de reserva, elígelo en el selector y vuelve a pedirla.';
/** Backwards-compatible alias kept so older imports read the current backup offer. */
export const SUNO_OFFER = FLOW_MUSIC_OFFER;

/**
 * The engine of a documentary's songs: the one picked for it; without one, the engine that made the songs it already has
 * (a soundtrack left halfway is finished with the same sound); and Suno when it has none yet.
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
 * the offer of Flow Music when it was Suno's. The caller makes sure no other song with the same track number is under way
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
    const fail = (why: string) => finish(() => reject(order.engine === 'SUNO' ? `${why} ${FLOW_MUSIC_OFFER}` : why));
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

export interface SongVersionsResult {
  orderId: string;
  versions: Array<{ version: number; dataUrl: string }>;
  expectedTotal: number;
}

export function extensionSupportsSongVersions(): boolean {
  if (typeof document === 'undefined') return true;
  return document.documentElement?.getAttribute?.('data-huellas-song-versions') === '1';
}

/**
 * Asks for a song and keeps up to two distinct versions keyed by `versionIndex` (e.g. Suno generates 2 tracks).
 * Strictly binds BOTH audio captures and errors to a unique `orderId` so late messages or unrelated errors can
 * never enter another gancho or close the active order prematurely.
 */
export function requestSongVersions(
  order: WebBridgeCommandPayload & {
    engine: MusicEngine;
    trackNumber: number;
    captureBothVersions?: boolean;
    orderId?: string;
  },
  onNote?: (text: string) => void
): Promise<SongVersionsResult> {
  if (!extensionSupportsSongVersions()) {
    return Promise.reject(
      'La extensión de Huellas en Chrome está desactualizada (no soporta versiones ni identificador de pedido). Recarga la extensión antes de pedir la canción para no gastar créditos.'
    );
  }
  const name = musicEngineName(order.engine);
  const wantTwo = Boolean(order.captureBothVersions);
  const orderId =
    String(order.orderId || '').trim() ||
    `song_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const outgoingOrder = { ...order, orderId };

  return new Promise<SongVersionsResult>((resolve, reject) => {
    const byVersion = new Map<number, string>();
    let expectedTotal = wantTwo ? 2 : 1;
    let finished = false;
    const finish = (fn: () => void) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      fn();
    };
    const snapshot = () =>
      Array.from(byVersion.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([version, dataUrl]) => ({ version, dataUrl }));
    const fail = (why: string) => {
      if (byVersion.size > 0) {
        onNote?.(`Solo llegó ${byVersion.size} de ${expectedTotal} versiones de ${name} (${why}).`);
        finish(() => resolve({ orderId, versions: snapshot(), expectedTotal }));
        return;
      }
      finish(() => reject(order.engine === 'SUNO' ? `${why} ${FLOW_MUSIC_OFFER}` : why));
    };
    const timer = window.setTimeout(
      () => fail(`${name} no entregó la canción en ${SONG_WAIT_MS / 60000} minutos.`),
      SONG_WAIT_MS
    );
    const onMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || msg.source !== 'HUELLAS_EXTENSION') return;
      const mine = Number(msg.trackNumber) === order.trackNumber;
      const msgOrderId = String(msg.orderId || '').trim();
      if (msg.type === 'SUNO_AUDIO_CAPTURED') {
        if (!mine || msg.fromPassiveScan) return;
        // Strict orderId match prevents late audio from a timed-out order from entering this hook.
        if (msgOrderId !== orderId) return;
        const dataUrl = String(msg.audioDataUrl || '');
        if (!/^data:audio\//i.test(dataUrl)) {
          fail(`${name} creó la canción, pero su audio llegó vacío.`);
          return;
        }
        const hasExplicitVer = msg.versionIndex !== undefined && msg.versionIndex !== null && String(msg.versionIndex).trim() !== '';
        const rawVer = hasExplicitVer ? Number(msg.versionIndex) : !wantTwo ? 1 : NaN;
        // Only versions 1 and 2 are valid (accept implicit v1 only when a single track was requested, e.g. Flow Music).
        if (!Number.isInteger(rawVer) || (rawVer !== 1 && rawVer !== 2)) return;
        const verIdx = rawVer;
        // Ignore duplicate deliveries of a version we already received or identical audio under the other slot.
        if (byVersion.has(verIdx)) return;
        const otherVer = verIdx === 1 ? 2 : 1;
        if (byVersion.get(otherVer) === dataUrl) return;
        byVersion.set(verIdx, dataUrl);
        // Never shrink expectedTotal below 2 when both versions were requested — keep 2 so incomplete pairs require confirmation.
        if (!wantTwo && Number(msg.totalVersions) >= 1) {
          expectedTotal = Math.min(2, Number(msg.totalVersions));
        }
        if (!wantTwo || !msg.moreVersionsComing || byVersion.size >= expectedTotal) {
          if (wantTwo && byVersion.size < 2) {
            onNote?.(`Solo llegó ${byVersion.size} de 2 versiones de ${name}. Se pedirá confirmación antes de sustituir la anterior.`);
          }
          finish(() => resolve({ orderId, versions: snapshot(), expectedTotal }));
        } else {
          onNote?.(`Versión ${verIdx} de ${expectedTotal} recibida; descargando la siguiente…`);
        }
      } else if (msg.type === 'BRIDGE_STATUS' && msg.service === 'SUNO') {
        const matchesOrder = msgOrderId ? msgOrderId === orderId : false;
        if (msg.status === 'ERROR') {
          // Only accept errors explicitly tagged with this orderId (never unrelated untagged errors)
          if (matchesOrder) {
            fail(String(msg.message || `${name} no pudo crear la canción.`).replace(/^\s*(⚠️|🛑)\s*/u, ''));
          }
        } else if (mine && matchesOrder && msg.message) {
          onNote?.(String(msg.message));
        }
      }
    };
    window.addEventListener('message', onMessage);
    sendCommandToWebBridge('SUNO', outgoingOrder);
  });
}
