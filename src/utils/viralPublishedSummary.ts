/**
 * Which documentaries have ALL their viral clips published: a label in the documentary selectors.
 * Asked to the Mac (it has every saved list); with the Mac off, counted from each documentary's copy of the
 * clip texts on GitHub Pages. Viral Clips also reports its own list the moment a clip is marked.
 */
import { useEffect, useState } from 'react';
import { getMediaBridgeSnapshot, getOrderedMediaBridgeBases, isLocalMediaRuntimeOrigin } from './mediaBridge';

export interface ViralPublishedCount {
  total: number;
  published: number;
  /** When a clip of the documentary was last marked as published (0: never) */
  lastPublishedAt: number;
}
/** The same moment, read from a clip list. */
export function viralLastPublishedAt(clips: any[]): number {
  return (Array.isArray(clips) ? clips : [])
    .filter((c) => c?.published)
    .reduce((m, c) => Math.max(m, Number(c?.publishedChangedAt) || Date.parse(String(c?.publishedAt || '')) || 0), 0);
}
const counts = new Map<string, ViralPublishedCount>();
// When each documentary's trailers were marked as published, as this page knows it (0: not published), keyed
// "<docId>#<1|2>". A published trailer moves its documentary up the list as a clip does; it is not counted
// among the clips.
const trailerMarks = new Map<string, number>();
type TrailerSlotN = 1 | 2 | 3 | 4 | 5;
// (12/18/2026) four trailers per documentary; 3 and 4 count for the "all published" label only once they are made
// (12/28/2026) and 5, «Línea del tiempo»: it counts once made, or where there is no trailer 2
const TRAILER_SLOT_LIST: TrailerSlotN[] = [1, 2, 3, 4, 5];
const trailerKey = (docId: string, slot: TrailerSlotN) => `${docId}#${slot}`;
// What the Mac says of each trailer ("<docId>#<slot>": published), for the ones this device has not marked itself
const macTrailers = new Map<string, boolean>();
// Trailers 2 to 5 that exist (made), as the Mac (or GitHub's copy) says
const trailerMade = new Set<string>();
const trailerIsPublished = (docId: string, slot: TrailerSlotN) => {
  const key = trailerKey(docId, slot);
  return (trailerMarks.get(key) || 0) > 0 || (!reportedHere.has(key) && macTrailers.get(key) === true);
};
const trailerNeeded = (docId: string, slot: TrailerSlotN) => {
  if (slot === 1) return true;
  if (trailerMade.has(trailerKey(docId, slot))) return true;
  const second = trailerMade.has(trailerKey(docId, 2)) || trailerIsPublished(docId, 2);
  return (slot === 2 && second) || (slot === 5 && !second);
};
const trailerMarkOf = (docId: string) => Math.max(...TRAILER_SLOT_LIST.map((slot) => trailerMarks.get(trailerKey(docId, slot)) || 0));
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());
// Documentaries (and trailers) whose numbers this device reported itself: newer than GitHub's copy with the Mac off
const reportedHere = new Set<string>();

/** Viral Clips tells when one of the trailers on screen was marked as published (0: it is not), so the list moves at once. */
export function reportViralTrailerPublished(docId: string, at: number, slot: TrailerSlotN = 1): void {
  if (!docId) return;
  const v = Math.max(0, Number(at) || 0);
  const key = trailerKey(docId, slot);
  reportedHere.add(key);
  // (a trailer 3 or 4 on screen is a made one: it counts for the "all published" label)
  if (slot > 1) trailerMade.add(key);
  if (trailerMarks.get(key) === v) return;
  trailerMarks.set(key, v);
  notify();
}

function macOrigin(): string {
  if (typeof window === 'undefined' || isLocalMediaRuntimeOrigin()) return '';
  const origin = String(getMediaBridgeSnapshot().activeOrigin || getOrderedMediaBridgeBases()[0] || '').replace(/\/+$/, '');
  return origin && origin !== window.location.origin ? origin : '';
}

/** Viral Clips tells what its list on screen has (so the label changes at once). */
export function reportViralPublishedCount(docId: string, total: number, published: number, lastPublishedAt = 0): void {
  if (!docId) return;
  reportedHere.add(docId);
  const prev = counts.get(docId);
  if (prev && prev.total === total && prev.published === published && prev.lastPublishedAt === lastPublishedAt) return;
  counts.set(docId, { total, published, lastPublishedAt });
  notify();
}

let refreshing = false;
let lastIds: string[] = [];
let lastRefreshAt = 0;
/** Asked again now (the page came back to the front, the selector was touched): the list's order follows marks made
 *  on other devices without waiting for the next round or for a documentary to be opened (12/07/2026: the order
 *  only caught up when a documentary was entered, because that changed the list of ids). At most every 3 s. */
export function refreshViralPublishedNow(): void {
  if (lastIds.length === 0 || Date.now() - lastRefreshAt < 3000) return;
  void refreshViralPublishedCounts(lastIds);
}
async function refreshViralPublishedCounts(docIds: string[]): Promise<void> {
  lastIds = docIds;
  if (refreshing || typeof window === 'undefined') return;
  refreshing = true;
  lastRefreshAt = Date.now();
  try {
    let fromMac: Record<string, ViralPublishedCount> | null = null;
    try {
      const origin = macOrigin();
      if (origin || isLocalMediaRuntimeOrigin()) {
        const ctrl = new AbortController();
        const timer = window.setTimeout(() => ctrl.abort(), 6000);
        const resp = await fetch(`${origin}/api/viral-clips/published-summary`, { cache: 'no-store', signal: ctrl.signal });
        window.clearTimeout(timer);
        const data = resp.ok ? await resp.json() : null;
        if (data?.ok && data.docs && typeof data.docs === 'object') fromMac = data.docs;
      }
    } catch {}
    if (fromMac) {
      for (const [docId, c] of Object.entries(fromMac)) {
        counts.set(docId, { total: Number(c?.total) || 0, published: Number(c?.published) || 0, lastPublishedAt: Number(c?.lastPublishedAt) || 0 });
        const tr: any = (c as any)?.trailers;
        const needed: any = (c as any)?.trailersNeeded;
        for (const slot of TRAILER_SLOT_LIST) {
          macTrailers.set(trailerKey(docId, slot), Array.isArray(tr) && tr[slot - 1] === true);
          if (Array.isArray(needed) && needed[slot - 1] === true) trailerMade.add(trailerKey(docId, slot));
          else if (slot > 1) trailerMade.delete(trailerKey(docId, slot));
        }
      }
    } else if (!isLocalMediaRuntimeOrigin()) {
      // Mac off: the copies of the texts on GitHub Pages carry each clip's "published" mark (and the trailer's)
      await Promise.all(
        docIds.map(async (docId) => {
          const safeId = docId.replace(/[^a-zA-Z0-9_-]+/g, '_');
          try {
            const resp = await fetch(`${import.meta.env.BASE_URL}data/viral_clips_${safeId}.json?t=${Date.now()}`, {
              cache: 'no-store',
            });
            if (!resp.ok) return;
            const copy = await resp.json();
            const clips: any[] = Array.isArray(copy?.clips) ? copy.clips : [];
            // What Viral Clips reported on this device (a mark made with the Mac off) is newer than the copy
            // (12/07/2026: any other copy is read again on every refresh; it used to keep the first one read)
            if (!reportedHere.has(docId)) {
              counts.set(docId, { total: clips.length, published: clips.filter((c) => c?.published).length, lastPublishedAt: viralLastPublishedAt(clips) });
            }
          } catch {}
          for (const slot of TRAILER_SLOT_LIST) {
            try {
              const key = trailerKey(docId, slot);
              if (reportedHere.has(key)) continue;
              const resp = await fetch(`${import.meta.env.BASE_URL}data/viral_trailer_${safeId}${slot > 1 ? `_${slot}` : ''}.json?t=${Date.now()}`, {
                cache: 'no-store',
              });
              if (!resp.ok) continue;
              const copy = await resp.json();
              if (slot > 1) trailerMade.add(key);
              trailerMarks.set(key, copy?.published ? Number(copy.publishedChangedAt) || Date.parse(String(copy.publishedAt || '')) || 0 : 0);
            } catch {}
          }
        })
      );
    }
    notify();
  } finally {
    refreshing = false;
  }
}

/** Ids of the documentaries whose viral clips are all published (kept up to date while the page is open). */
export function useViralFullyPublishedDocIds(docIds: string[]): Set<string> {
  const [, setTick] = useState(0);
  const key = docIds.join('|');
  useEffect(() => {
    const onChange = () => setTick((t) => t + 1);
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, []);
  useEffect(() => {
    if (!key) return;
    const ids = key.split('|');
    void refreshViralPublishedCounts(ids);
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void refreshViralPublishedCounts(ids);
    }, 20000);
    // Back to the front (another tab, the phone unlocked): asked at once
    const onBack = () => {
      if (document.visibilityState !== 'hidden') refreshViralPublishedNow();
    };
    document.addEventListener('visibilitychange', onBack);
    window.addEventListener('focus', onBack);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onBack);
      window.removeEventListener('focus', onBack);
    };
  }, [key]);
  const done = new Set<string>();
  // Every viral clip AND every trailer (12/07/2026; trailers 3 and 4 once they are made)
  for (const [docId, c] of counts) {
    if (c.total > 0 && c.published >= c.total && TRAILER_SLOT_LIST.every((slot) => !trailerNeeded(docId, slot) || trailerIsPublished(docId, slot))) done.add(docId);
  }
  return done;
}

/**
 * The documentaries for a selector, as a rota (12/07/2026, the user's order): first the ones with nothing
 * published yet (the newest first), then the one whose last published clip or trailer is the oldest… and last the one
 * published most recently, so publishing something sends its documentary to the end of the list. Documentaries
 * with no viral clips at all stay after them, in their usual order, and the ones with everything published last.
 */
export function useDocsByLastViralPublished<T extends { id: string; createdAt?: string | number; title?: string }>(docs: T[]): T[] {
  const done = useViralFullyPublishedDocIds(docs.map((d) => d.id));
  const at = (d: T) => Math.max(counts.get(d.id)?.lastPublishedAt || 0, trailerMarkOf(d.id));
  const born = (d: T) => (typeof d.createdAt === 'number' ? d.createdAt : Date.parse(String(d.createdAt || '')) || 0);
  // 0: nothing published yet — the newest documentary first (one just created or imported goes to the top,
  //    12/07/2026); 1: something published (oldest mark first); 3: everything published (clips and both
  //    trailers): they stay at the bottom, the oldest finished first
  // 4: the test documentaries («Prueba» and «Prueba Inglés»), always last
  const isTest = (d: T) => /^prueba(\s+ingl[eé]s)?$/i.test(String(d.title || '').trim());
  const rank = (d: T) => (isTest(d) ? 4 : done.has(d.id) ? 3 : at(d) > 0 ? 1 : 0);
  return docs
    .map((d, i) => ({ d, i }))
    .sort((a, b) => rank(a.d) - rank(b.d) || (rank(a.d) === 0 ? born(b.d) - born(a.d) : at(a.d) - at(b.d)) || a.i - b.i)
    .map((x) => x.d);
}
