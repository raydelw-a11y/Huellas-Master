/**
 * Clip review status helpers (Raydel 12/31/2026 12:07 AM):
 * Replaces the ambiguous "pendiente de revisión" label with explicit, factual status:
 * - Raydel approved (`reviewedForEditor === true`) -> "☑️ Revisado" / "— aceptada"
 * - Reviewed by agents/page (`agentReviews.length > 0`) -> "Falta tu OK · Revisado por: <names> (<date>)"
 * - No recorded reviews (including historical clips) -> "Sin revisar"
 *
 * NEVER invents reviews: only displays entries actually recorded in `clip.agentReviews`.
 */

import { isClipEffectivelyReviewed } from './clipReviewFilter';

export interface ClipAgentReview {
  /** Reviewer name (e.g. "Historiador", "Video 36", "Video Auditor", "Gemini web", "Página"). */
  by: string;
  /** Epoch milliseconds when the review was recorded. */
  atMs: number;
  /** Optional short note about what was checked. */
  note?: string;
  /** Deterministic media version key (`getClipReviewVersionKey(clip)`) that was reviewed. */
  versionKey?: string;
}

export interface ClipReviewBadgeState {
  kind: 'approved' | 'agent_reviewed' | 'unreviewed';
  label: string;
  archiveLabel: string;
  tooltip: string;
  reviews: ClipAgentReview[];
}

const MAX_AGENT_REVIEWS = 20;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;

function cleanReviewerName(raw: unknown): string {
  return String(raw || '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

function cleanReviewNote(raw: unknown): string {
  return String(raw || '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function isReservedReviewerName(by: string): boolean {
  return /^raydel\b/i.test(by);
}

export function normalizeClipAgentReviews(
  raw: unknown,
  opts?: { nowMs?: number; clearedAt?: number; expectedVersionKey?: string }
): ClipAgentReview[] {
  if (!Array.isArray(raw)) return [];
  const nowMs = Number.isFinite(Number(opts?.nowMs)) ? Number(opts!.nowMs) : Date.now();
  const clearedAt = Number.isFinite(Number(opts?.clearedAt)) && Number(opts!.clearedAt) > 0 ? Math.floor(Number(opts!.clearedAt)) : 0;
  const hasExpectedVerParam = opts !== undefined && 'expectedVersionKey' in opts;
  const expectedVer = String(opts?.expectedVersionKey || '').trim();
  // Skeptic R3 #2: if caller explicitly validates against current clip media version and the clip has NO media version,
  // drop all reviews so an empty/missing-media clip can NEVER show old "Revisado por" entries.
  if (hasExpectedVerParam && !expectedVer) return [];
  const byKey = new Map<string, ClipAgentReview>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const by = cleanReviewerName((item as any).by);
    const rawAt = Number((item as any).atMs);
    if (!by || isReservedReviewerName(by)) continue;
    if (!Number.isFinite(rawAt) || rawAt <= 0 || rawAt > nowMs) continue;
    const atMs = Math.floor(rawAt);
    if (clearedAt > 0 && atMs <= clearedAt) continue;
    const versionKey = String((item as any).versionKey || '').trim();
    // Skeptic R2 #2 + R3 #1: exact match without truncating long archive URLs
    if (hasExpectedVerParam && versionKey !== expectedVer) continue;
    const note = cleanReviewNote((item as any).note);
    const key = by.toLowerCase();
    const prev = byKey.get(key);
    if (!prev || atMs > prev.atMs || (atMs === prev.atMs && note && !prev.note)) {
      byKey.set(key, {
        by,
        atMs,
        ...(note ? { note } : {}),
        ...(versionKey ? { versionKey } : {}),
      });
    }
  }
  return Array.from(byKey.values())
    .sort((a, b) => a.atMs - b.atMs || a.by.localeCompare(b.by))
    .slice(-MAX_AGENT_REVIEWS);
}

export function mergeClipAgentReviews(
  a: unknown,
  b: unknown,
  opts?: { nowMs?: number; clearedAt?: number; expectedVersionKey?: string }
): ClipAgentReview[] {
  const listA = Array.isArray(a) ? a : [];
  const listB = Array.isArray(b) ? b : [];
  if (listA.length === 0 && listB.length === 0) return [];
  return normalizeClipAgentReviews([...listA, ...listB], opts);
}

export function parseStrictPositiveClipNumber(raw: unknown): number | null {
  const s = String(raw ?? '').trim();
  if (!/^[1-9]\d*$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Deterministic version key bound to the clip's current video or archive image media. */
export function getClipReviewVersionKey(clip: any): string {
  if (!clip || typeof clip !== 'object') return '';
  const vidFile = String(clip.videoSavedFileName || '').trim().normalize('NFC');
  const vidAt = Number(clip.videoSavedAt || 0);
  const archUrl = String(clip.archiveImage?.imageUrl || '').trim();
  const archAt = Number(clip.archiveUpdatedAt || 0);
  const parts: string[] = [];
  if (vidFile) parts.push(`file:${vidFile}`);
  if (Number.isFinite(vidAt) && vidAt > 0) parts.push(`saved:${Math.floor(vidAt)}`);
  if (archUrl) parts.push(`arch:${archUrl}`);
  if (Number.isFinite(archAt) && archAt > 0) parts.push(`archAt:${Math.floor(archAt)}`);
  return parts.join('|');
}

export function verifyClipReviewTargetVersion(
  clip: any,
  expected: { expectedVersionKey?: unknown }
): { ok: true; versionKey: string } | { ok: false; status: 400 | 409; error: string } {
  // Skeptic R2 #1: strictly require `expectedVersionKey` (never filename alone, which collides when a regenerated clip reuses the same name!).
  const expKey = String(expected?.expectedVersionKey || '').trim();
  if (!expKey) {
    return {
      ok: false,
      status: 400,
      error: 'Debes indicar la clave de versión exacta revisada del clip (expectedVersionKey).',
    };
  }
  const curKey = getClipReviewVersionKey(clip);
  if (!curKey) {
    return {
      ok: false,
      status: 409,
      error: 'El clip todavía no tiene versión de archivo o imagen registrada para revisar.',
    };
  }
  if (curKey !== expKey) {
    return {
      ok: false,
      status: 409,
      error: 'La versión del clip cambió desde que lo revisaste; revisa la versión actual.',
    };
  }
  return { ok: true, versionKey: curKey };
}

export function appendClipAgentReview(
  existing: unknown,
  entry: { by: unknown; atMs?: unknown; note?: unknown; versionKey?: unknown },
  opts?: { nowMs?: number; clearedAt?: number; expectedVersionKey?: string }
): { ok: true; reviews: ClipAgentReview[] } | { ok: false; status?: 400 | 409; error: string } {
  const nowMs = Number.isFinite(Number(opts?.nowMs)) ? Number(opts!.nowMs) : Date.now();
  const clearedAt = Number.isFinite(Number(opts?.clearedAt)) && Number(opts!.clearedAt) > 0 ? Math.floor(Number(opts!.clearedAt)) : 0;
  const expectedVersionKey = String(opts?.expectedVersionKey || entry?.versionKey || '').trim();
  const by = cleanReviewerName(entry?.by);
  if (!by) {
    return { ok: false, status: 400, error: 'Falta el nombre de quién revisó el clip (by).' };
  }
  if (isReservedReviewerName(by)) {
    return {
      ok: false,
      status: 400,
      error: 'El OK de Raydel se registra con la marca oficial de revisado, no como revisión de agente.',
    };
  }
  const hasRawAt = entry?.atMs !== undefined && entry?.atMs !== null && String(entry.atMs).trim() !== '';
  const rawAt = hasRawAt ? Number(entry?.atMs) : Math.floor(nowMs);
  if (!Number.isFinite(rawAt) || rawAt <= 0 || rawAt > nowMs) {
    return { ok: false, status: 400, error: 'Fecha de revisión inválida o futura.' };
  }
  const atMs = Math.floor(rawAt);
  if (clearedAt > 0 && atMs <= clearedAt) {
    return {
      ok: false,
      status: 409,
      error: 'La revisión corresponde a una versión anterior descartada del clip.',
    };
  }
  const note = cleanReviewNote(entry?.note);
  const newEntry: ClipAgentReview = {
    by,
    atMs,
    ...(note ? { note } : {}),
    ...(expectedVersionKey ? { versionKey: expectedVersionKey } : {}),
  };
  const reviews = mergeClipAgentReviews(existing, [newEntry], { nowMs, clearedAt, expectedVersionKey });
  return { ok: true, reviews };
}

export function formatClipReviewDate(atMs: number, timeZone = 'America/New_York'): string {
  if (!Number.isFinite(atMs) || atMs <= 0) return '';
  try {
    const d = new Date(atMs);
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      month: '2-digit',
      day: '2-digit',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
    const mm = get('month');
    const dd = get('day');
    const yyyy = get('year');
    const hh = get('hour');
    const min = get('minute');
    const dp = get('dayPeriod');
    if (mm && dd && yyyy && hh && min && dp) {
      return `${mm}/${dd}/${yyyy} ${hh}:${min} ${dp}`;
    }
  } catch {}
  return new Date(atMs).toISOString().slice(0, 16).replace('T', ' ');
}

export function getClipReviewBadgeState(
  clip:
    | {
        reviewedForEditor?: boolean;
        reviewedUpdatedAt?: number;
        videoAuditStatus?: string;
        auditStatus?: string;
        videoAuditIssues?: unknown[];
        agentReviews?: ClipAgentReview[];
        agentReviewsClearedAt?: number;
        videoSavedFileName?: string;
        videoSavedAt?: number;
        archiveImage?: { imageUrl?: string };
        archiveUpdatedAt?: number;
      }
    | null
    | undefined,
  timeZone = 'America/New_York',
  isIssue = false
): ClipReviewBadgeState {
  const expectedVersionKey = getClipReviewVersionKey(clip);
  const clearedAt = Number(clip?.agentReviewsClearedAt || 0);
  const reviews = normalizeClipAgentReviews(clip?.agentReviews, { clearedAt, expectedVersionKey });
  const detailLines = reviews.map((r) => {
    const when = formatClipReviewDate(r.atMs, timeZone);
    return `${r.by} (${when})${r.note ? `: ${r.note}` : ''}`;
  });

  if (isClipEffectivelyReviewed(clip, isIssue)) {
    return {
      kind: 'approved',
      label: '☑️ Revisado',
      archiveLabel: '— aceptada',
      tooltip:
        detailLines.length > 0
          ? `Aprobado por Raydel. Revisado también por: ${detailLines.join(' · ')}`
          : 'Aprobado por Raydel para el Editor de Video.',
      reviews,
    };
  }

  if (reviews.length > 0) {
    const names = reviews.map((r) => r.by).join(', ');
    const latestMs = Math.max(...reviews.map((r) => r.atMs));
    const latestDate = formatClipReviewDate(latestMs, timeZone);
    const text = `Falta tu OK · Revisado por: ${names} (${latestDate})`;
    return {
      kind: 'agent_reviewed',
      label: text,
      archiveLabel: `— ${text}`,
      tooltip: `Falta tu OK final. Revisiones registradas: ${detailLines.join(' · ')}`,
      reviews,
    };
  }

  return {
    kind: 'unreviewed',
    label: 'Sin revisar',
    archiveLabel: '— Sin revisar',
    tooltip: 'Sin revisiones registradas todavía.',
    reviews: [],
  };
}
