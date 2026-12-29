import { useEffect } from 'react';
import { isHuellasExtensionDetected } from '../utils/webStudioBridge';
import { requestTrailerSong, trailerSongServerApi } from '../utils/trailerSong';
import { resolveMusicEngine } from '../utils/musicEngine';

/**
 * The trailer songs asked for from a device without the Chrome extension (the iPhone; 12/10/2026). Flow Music and
 * Suno are only reached through the extension, in the Mac's Chrome: the order waits on the Mac, and the Huellas page
 * open there (any view; this is mounted with the app) takes it, asks for the song, and hands it to the server, which
 * mounts the trailer by itself. Draws nothing. On a page without the extension it does nothing at all.
 */
export function TrailerSongRelay() {
  useEffect(() => {
    let stopped = false;
    let busy = false;
    const w = window as any;
    const post = (pathname: string, body: unknown) =>
      fetch(trailerSongServerApi(pathname), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const tick = async () => {
      if (stopped || busy || !isHuellasExtensionDetected()) return;
      // One song at a time: a documentary song or a trailer song asked from this page goes first
      if (w.__HUELLAS_SUNO_TRACK_BUSY__ || w.__HUELLAS_HOOK_SONG_BUSY__ || Number(w.__HUELLAS_TRAILER_SONG_SLOT__) || w.__HUELLAS_TRAILER_SONG_RELAY__) return;
      busy = true;
      let tid = '';
      let key = '';
      let relaying = false;
      try {
        const r = await fetch(trailerSongServerApi('/api/viral-clips/trailer/song-orders'), { cache: 'no-store' });
        const data = r.ok ? await r.json() : null;
        const order = Array.isArray(data?.orders) ? data.orders[0] : null;
        if (!order?.tid) return;
        // Taken by one page only (another tab or browser may be asking too)
        const claim = await post('/api/viral-clips/trailer/song-orders/claim', { tid: order.tid, key: order.key });
        const claimed = claim.ok ? await claim.json() : null;
        if (!claimed?.ok) return;
        tid = String(order.tid);
        key = String(order.key || '');
        w.__HUELLAS_TRAILER_SONG_RELAY__ = true;
        relaying = true;
        const dataUrl = await requestTrailerSong(resolveMusicEngine(order.engine), String(order.styles || ''), String(order.songTitle || ''));
        const saved = order.clipId
          ? await post('/api/viral-clips/original/music', { docId: order.docId, clipId: order.clipId, orderKey: key, audioDataUrl: dataUrl })
          : await post('/api/viral-clips/trailer/music', { docId: order.docId, slot: order.slot, orderKey: key, audioDataUrl: dataUrl });
        const savedData = await saved.json().catch(() => ({}));
        if (!saved.ok || !savedData?.ok) throw String(savedData?.error || 'La Mac no pudo guardar la canción.');
        tid = '';
      } catch (why) {
        if (tid) void post('/api/viral-clips/trailer/song-orders/fail', { tid, key, error: String(why).replace(/^\s*(⚠️|🛑)\s*/u, '') }).catch(() => {});
      } finally {
        busy = false;
        if (relaying) w.__HUELLAS_TRAILER_SONG_RELAY__ = false;
      }
    };
    const timer = window.setInterval(() => void tick(), 8000);
    const first = window.setTimeout(() => void tick(), 3000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.clearTimeout(first);
    };
  }, []);
  return null;
}
