/**
 * Deterministic, fail-CLOSED linker & synchronizer from Cola de Videos (`cola.json`)
 * to Viral Clips cards (`data/viral-clips/saved/<docId>.json`) and Documentary Trailers
 * (`data/viral-clips/trailers/<tid>/published.json`).
 *
 * Triggered automatically when a piece is marked published in Cola (`POST /api/cola-videos/sync-published`),
 * and exposes a 100% read-only audit (`auditColaPublishedSync`) so old data is NEVER mutated silently.
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizePublishedNetworks, type ViralSocialNetwork } from '../src/utils/viralPublishNetworks';

export interface ColaPublishedItemLike {
  id?: string;
  docId?: string;
  docLabel?: string;
  clipId?: string;
  slot?: number | string;
  pieceType?: string;
  type?: string;
  title?: string;
  filename?: string;
  mp4Path?: string;
  status?: string;
  networks?: Record<string, { published?: boolean; url?: string; at?: string } | undefined>;
}

export interface DocSummaryLike {
  id: string;
  videoNumber?: number;
  title?: string;
  topic?: string;
  folderName?: string;
}

export interface SavedViralClipLike {
  id: string;
  title?: string;
  published?: boolean;
  publishedAt?: string;
  publishedNetworks?: string[];
  publishedChangedAt?: number;
  savedFileName?: string;
  exportFileName?: string;
  originalVideo?: { mp4Path?: string } | null;
}

export type ResolvedColaTarget =
  | {
      ok: true;
      kind: 'viral';
      docId: string;
      clipId: string;
      matchBy: 'clipId' | 'filename' | 'vcIndex+title' | 'title';
      clipTitle: string;
    }
  | {
      ok: true;
      kind: 'trailer';
      docId: string;
      slot: 1 | 2 | 3 | 4 | 5;
      markId: string;
      matchBy: 'slot' | 'filename' | 'id' | 'title';
    }
  | {
      ok: false;
      reason: string;
    };

const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'that',
  'with',
  'from',
  'this',
  'into',
  'over',
  'under',
  'when',
  'what',
  'where',
  'who',
  'why',
  'how',
  'was',
  'were',
  'are',
  'has',
  'have',
  'had',
  'not',
  'but',
  'all',
  'one',
  'two',
  'las',
  'los',
  'del',
  'con',
  'por',
  'para',
  'una',
  'uno',
  'que',
  'como',
  'video',
  'viral',
  'clip',
  'trailer',
  'tráiler',
  'pov',
  'nuevo',
  'epic',
  'epico',
  'épico',
  'timeline',
]);

export function tokenizeTitle(raw: unknown): Set<string> {
  const s = String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const out = new Set<string>();
  if (!s) return out;
  for (const tok of s.split(/\s+/)) {
    if (tok.length < 3 && !/^\d{2,}$/.test(tok)) continue;
    if (STOPWORDS.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

function parseColaTimestampMs(raw: string): number {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  const direct = Date.parse(s);
  if (Number.isFinite(direct)) return direct;
  // Handle "MM/DD/YYYY H:MM PM" or "MM/DD/YYYY H:MM PM EST"
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (m) {
    let hh = Number(m[4]) % 12;
    if (m[6].toUpperCase() === 'PM') hh += 12;
    return Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2]), hh, Number(m[5]));
  }
  return NaN;
}

export function extractPublishedNetworksFromColaItem(item: ColaPublishedItemLike): {
  networks: ViralSocialNetwork[];
  latestAt: string;
} {
  const rawNets: string[] = [];
  let latestAt = '';
  let latestMs = -Infinity;
  const netObj = item?.networks && typeof item.networks === 'object' ? item.networks : {};
  for (const [k, v] of Object.entries(netObj)) {
    if (v && v.published === true) {
      rawNets.push(k);
      const atStr = String(v.at || '').trim();
      if (atStr) {
        const ms = parseColaTimestampMs(atStr);
        if (Number.isFinite(ms)) {
          if (ms > latestMs) {
            latestMs = ms;
            latestAt = atStr;
          }
        } else if (!latestAt) {
          latestAt = atStr;
        }
      }
    }
  }
  return {
    networks: normalizePublishedNetworks(rawNets),
    latestAt,
  };
}

function extractVideoNumbersFromColaItem(item: ColaPublishedItemLike): Set<number> {
  const found = new Set<number>();
  const label = String(item.docLabel || '');
  const filename = String(item.filename || path.basename(String(item.mp4Path || '')));
  const idStr = String(item.id || '');

  // Match "Video 35" or "Video_35_" explicitly (never confuse "_v5_" render version with video number!)
  for (const src of [label, filename]) {
    const m = src.match(/(?:^|[^a-z0-9])Video[\s_-]+0*(\d{1,3})(?=$|[^0-9])/i);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0) found.add(n);
    }
  }
  // In item.id (e.g. "p21-v32-vc2" or "v35-vc3-palmar-ays"), accept v<N> only when followed by -vc / -t / -pov / -doc / end
  const mId = idStr.match(/(?:^|[-_])v0*(\d{1,3})(?=(?:[-_](?:vc\d+|t[1-5]|pov|doc|dyk)|$))/i);
  if (mId) {
    const n = Number(mId[1]);
    if (Number.isInteger(n) && n > 0) found.add(n);
  }
  return found;
}

function extractDocVideoNumbers(d: DocSummaryLike): Set<number> {
  const officialNum = Number(d.videoNumber);
  if (Number.isFinite(officialNum) && officialNum > 0) {
    return new Set([officialNum]);
  }
  const found = new Set<number>();
  const hay = `${d.title || ''} ${d.topic || ''} ${d.folderName || ''}`;
  const re = /(?:^|[^a-z0-9])(?:Video|Ep\.?)[\s_-]*0*(\d{1,3})(?=$|[^0-9])/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(hay)) !== null) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) found.add(n);
  }
  return found;
}

function docMatchesVideoNumber(d: DocSummaryLike, vNum: number): boolean {
  const nums = extractDocVideoNumbers(d);
  return nums.size === 1 && nums.has(vNum);
}

export function resolveDocIdForColaItem(item: ColaPublishedItemLike, docs: readonly DocSummaryLike[]): string | null {
  const refNums = extractVideoNumbersFromColaItem(item);
  // Fail CLOSED if label/filename/id contradict each other on video number
  if (refNums.size > 1) return null;
  const singleRefNum = refNums.size === 1 ? [...refNums][0] : null;

  const explicit = String(item.docId || '').trim();
  if (explicit) {
    const hit = docs.find((d) => d.id === explicit);
    if (hit) {
      // Skeptic R2 #1 + R5 #1: verify explicit docId does not contradict the video number in label/filename/id!
      if (singleRefNum !== null) {
        const hitNums = extractDocVideoNumbers(hit);
        if (hitNums.size > 0 && !(hitNums.size === 1 && hitNums.has(singleRefNum))) {
          return null;
        }
      }
      return explicit;
    }
    // Allow synthetic text-only docs (e.g. texto-mariel) that are not in documentaries.json,
    // but NEVER accept an unknown `doc-...` ID that does not exist in `docs`.
    if (/^texto-[a-z0-9_-]+$/i.test(explicit)) return explicit;
    return null;
  }
  if (singleRefNum !== null) {
    const matches = docs.filter((d) => docMatchesVideoNumber(d, singleRefNum));
    if (matches.length === 1) return matches[0].id;
  }
  return null;
}

function detectColaPieceKind(item: ColaPublishedItemLike): 'trailer' | 'viral' | 'documental' | 'unknown' {
  const pt = String(item.pieceType || item.type || '').trim().toLowerCase();
  if (pt === 'documental') return 'documental';
  if (pt === 'trailer') return 'trailer';
  if (pt === 'viral') return 'viral';
  const idStr = String(item.id || '');
  const fnStr = String(item.filename || '');
  const titleStr = String(item.title || '');
  if (/(?:^|[-_])t[1-5](?:$|[-_])/i.test(idStr) || /\bTrailer\s*[1-5]/i.test(fnStr) || /\bTr[aá]iler\s*[1-5]\b/i.test(titleStr)) {
    return 'trailer';
  }
  if (/(?:^|[-_])vc\d+/i.test(idStr) || /Viral_Clip_\d+/i.test(fnStr)) {
    return 'viral';
  }
  return 'unknown';
}

function extractTrailerSlot(item: ColaPublishedItemLike): { slot: 1 | 2 | 3 | 4 | 5; matchBy: 'slot' | 'filename' | 'id' | 'title' } | null {
  const nSlot = Number(item.slot);
  const explicitSlot = Number.isInteger(nSlot) && nSlot >= 1 && nSlot <= 5 ? nSlot : null;
  const fn = String(item.filename || path.basename(String(item.mp4Path || '')));
  const mFn = fn.match(/Trailer\s*([1-5])(?:EN|ES|\b|_)/i);
  const mId = String(item.id || '').match(/(?:^|[-_])t([1-5])(?:$|[-_])/i);
  const mTitle = String(item.title || '').match(/\bTr[aá]iler\s*([1-5])\b/i);
  const fnSlot = mFn ? Number(mFn[1]) : null;
  const idSlot = mId ? Number(mId[1]) : null;
  const titleSlot = mTitle ? Number(mTitle[1]) : null;
  // Fail CLOSED if ANY two sources (including explicit `slot`, filename, id, title) disagree on trailer slot!
  const foundSlots = new Set([explicitSlot, fnSlot, idSlot, titleSlot].filter((x): x is number => x !== null));
  if (foundSlots.size !== 1) return null;
  if (explicitSlot !== null) return { slot: explicitSlot as 1 | 2 | 3 | 4 | 5, matchBy: 'slot' };
  if (fnSlot !== null) return { slot: fnSlot as 1 | 2 | 3 | 4 | 5, matchBy: 'filename' };
  if (idSlot !== null) return { slot: idSlot as 1 | 2 | 3 | 4 | 5, matchBy: 'id' };
  if (titleSlot !== null) return { slot: titleSlot as 1 | 2 | 3 | 4 | 5, matchBy: 'title' };
  return null;
}

function extractVcNumberFromId(item: ColaPublishedItemLike): number | null {
  const mId = String(item.id || '').match(/(?:^|[-_])vc0*(\d{1,2})(?:$|[-_])/i);
  if (mId) {
    const n = Number(mId[1]);
    if (Number.isInteger(n) && n >= 1) return n;
  }
  return null;
}

function normBaseName(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  return path.basename(s).normalize('NFC').toLowerCase();
}

export function resolveColaItemToCardTarget(
  item: ColaPublishedItemLike,
  deps: {
    docs: readonly DocSummaryLike[];
    loadSavedClips: (docId: string) => SavedViralClipLike[];
  }
): ResolvedColaTarget {
  const kind = detectColaPieceKind(item);
  if (kind === 'documental') {
    return { ok: false, reason: 'Los documentales 16:9 no usan tarjeta de viral/tráiler.' };
  }
  if (kind === 'unknown') {
    return { ok: false, reason: 'No se pudo determinar si la pieza es viral o tráiler.' };
  }
  const docId = resolveDocIdForColaItem(item, deps.docs);
  if (!docId) {
    return { ok: false, reason: `No se pudo enlazar un documental único para "${item.docLabel || item.id || ''}".` };
  }

  if (kind === 'trailer') {
    const sl = extractTrailerSlot(item);
    if (!sl) {
      return { ok: false, reason: `Tráiler sin número de slot (1–5) claro en "${item.id || item.filename || ''}".` };
    }
    const markId = sl.slot === 1 ? '__trailer__' : `__trailer__${sl.slot}`;
    return { ok: true, kind: 'trailer', docId, slot: sl.slot, markId, matchBy: sl.matchBy };
  }

  // Viral clip resolution
  const clips = deps.loadSavedClips(docId);
  if (!clips.length) {
    return { ok: false, reason: `No hay lista de clips virales guardada para ${docId}.` };
  }

  // 1) Exact clipId
  const explicitClipId = String(item.clipId || '').trim();
  if (explicitClipId) {
    const hit = clips.find((c) => String(c?.id || '') === explicitClipId);
    if (hit) {
      return { ok: true, kind: 'viral', docId, clipId: hit.id, matchBy: 'clipId', clipTitle: String(hit.title || '') };
    }
    return { ok: false, reason: `El clipId "${explicitClipId}" no existe en la lista guardada de ${docId}.` };
  }

  // 2) Exact filename / mp4Path basename match
  const itemBase = normBaseName(item.filename) || normBaseName(item.mp4Path);
  if (itemBase) {
    const fnMatches = clips.filter((c) => {
      const cands = [c.savedFileName, c.exportFileName, c.originalVideo?.mp4Path].map(normBaseName).filter(Boolean);
      return cands.includes(itemBase);
    });
    if (fnMatches.length > 1) {
      return {
        ok: false,
        reason: `Múltiples tarjetas (${fnMatches.length}) comparten el archivo "${itemBase}" en ${docId}.`,
      };
    }
    if (fnMatches.length === 1) {
      return {
        ok: true,
        kind: 'viral',
        docId,
        clipId: fnMatches[0].id,
        matchBy: 'filename',
        clipTitle: String(fnMatches[0].title || ''),
      };
    }
  }

  // 3) Score REAL title token overlap across all saved clips of docId (NEVER fall back to filename for fuzzy matching!)
  const realTitleTokens = tokenizeTitle(item.title || '');
  if (realTitleTokens.size === 0) {
    return {
      ok: false,
      reason: `Sin título real ni coincidencia exacta de clipId/archivo en ${docId} para "${item.id || ''}".`,
    };
  }
  const scored = clips.map((c, idx) => {
    const cToks = tokenizeTitle(c.title || '');
    let shared = 0;
    for (const t of realTitleTokens) {
      if (cToks.has(t)) shared += 1;
    }
    const union = new Set([...realTitleTokens, ...cToks]).size;
    const jaccard = union > 0 ? shared / union : 0;
    return { clip: c, idx, shared, jaccard };
  });
  scored.sort((a, b) => b.jaccard - a.jaccard || b.shared - a.shared);
  const best = scored[0];
  const second = scored[1];
  const maxOtherSharedForBest = scored.slice(1).reduce((m, s) => Math.max(m, s.shared), 0);

  // Strong unique title match (must beat runner-up by Jaccard OR beat EVERY other clip by >= 2 shared tokens)
  if (
    best &&
    ((best.jaccard >= 0.45 && best.shared >= 2) || best.shared >= 3) &&
    best.shared > maxOtherSharedForBest &&
    (!second || best.jaccard - second.jaccard >= 0.18 || best.shared - maxOtherSharedForBest >= 2)
  ) {
    return {
      ok: true,
      kind: 'viral',
      docId,
      clipId: best.clip.id,
      matchBy: 'title',
      clipTitle: String(best.clip.title || ''),
    };
  }

  // 4) VC# index from item.id ONLY when confirmed by REAL item.title with >= 2 shared tokens
  // AND strictly more shared tokens than EVERY other clip in the list.
  const vcNum = extractVcNumberFromId(item);
  if (vcNum !== null && vcNum >= 1 && vcNum <= clips.length) {
    const byIdx = scored.find((s) => s.idx === vcNum - 1);
    const maxOtherShared = scored
      .filter((s) => s.idx !== vcNum - 1)
      .reduce((m, s) => Math.max(m, s.shared), 0);
    if (byIdx && byIdx.shared >= 2 && byIdx.shared > maxOtherShared) {
      return {
        ok: true,
        kind: 'viral',
        docId,
        clipId: byIdx.clip.id,
        matchBy: 'vcIndex+title',
        clipTitle: String(byIdx.clip.title || ''),
      };
    }
  }

  return {
    ok: false,
    reason: `No se encontró coincidencia inequívoca en ${docId} para "${item.title || item.id || ''}" (mejor coincidencia: ${best?.shared || 0} palabras).`,
  };
}

/**
 * Computes the next published networks for a card/trailer given its existing networks and a Cola sync event.
 * - On add (`removedNetwork` unset): unions existing card networks with Cola's published networks so manual marks
 *   from the UI are never lost.
 * - On explicit removal (`removedNetwork` set): removes only that network and retains any other published networks.
 */
export function mergeCardPublishedNetworks(
  existingNetworks: unknown,
  colaNetworks: readonly ViralSocialNetwork[],
  removedNetwork?: string
): ViralSocialNetwork[] {
  const cur = normalizePublishedNetworks(existingNetworks);
  const rem = normalizePublishedNetworks([removedNetwork])[0];
  // Skeptic R1 #4: Cola's current state wins over a stale removal event — if Cola currently has `rem` published,
  // ignore the obsolete removal so a delayed unpub can never erase a re-published network.
  if (rem && !colaNetworks.includes(rem)) {
    const base = new Set<ViralSocialNetwork>([...cur, ...colaNetworks]);
    base.delete(rem);
    return normalizePublishedNetworks([...base]);
  }
  return normalizePublishedNetworks([...cur, ...colaNetworks]);
}

export function loadSavedViralClipsFromFile(filePath: string): SavedViralClipLike[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed?.clips) ? parsed.clips : [];
  } catch {
    return [];
  }
}
