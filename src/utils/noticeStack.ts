import { useEffect, useRef, useState } from 'react';

export interface NoticeItem {
  id: number;
  text: string;
  at: number;
  key: string;
}

export const DEFAULT_NOTICE_TTL_MS = 4000;
export const DEFAULT_ERROR_NOTICE_TTL_MS = 8000;
export const DEFAULT_NOTICE_MAX = 3;

export function isErrorNoticeText(text: string): boolean {
  return /^\s*(?:⚠️|❌)/.test(String(text || ''));
}

/**
 * Turns a single "latest notice" string into a compact stack (Raydel 01/01/2027 12:33 PM):
 * - Normal notices auto-dismiss after `ttlMs` (default 4 s); error notices stay `errorTtlMs` (default 8 s).
 * - Maximum `max` (default 3) visible at once.
 * - Deduplicates repeated notices by normalized shape (updating timestamp in place).
 */
export function useNoticeStack(
  latest: string,
  ttlMs = DEFAULT_NOTICE_TTL_MS,
  options: { max?: number; errorTtlMs?: number; isSticky?: (text: string) => boolean } = {}
): { items: NoticeItem[]; dismiss: (id: number) => void } {
  const [items, setItems] = useState<NoticeItem[]>([]);
  const seqRef = useRef(0);
  const max = options.max ?? DEFAULT_NOTICE_MAX;
  const errorTtlMs = options.errorTtlMs ?? Math.max(ttlMs, DEFAULT_ERROR_NOTICE_TTL_MS);
  const isStickyRef = useRef(options.isSticky);
  isStickyRef.current = options.isSticky;

  useEffect(() => {
    const text = String(latest || '').trim();
    if (!text) return;
    const key = text.replace(/\d+(?:[.,:]\d+)*/g, '#').slice(0, 80);
    setItems((prev) => {
      const now = Date.now();
      const idx = prev.findIndex((it) => it.key === key);
      if (idx >= 0) {
        if (prev[idx].text === text) return prev.map((it, i) => (i === idx ? { ...it, at: now } : it));
        return prev.map((it, i) => (i === idx ? { ...it, text, at: now } : it));
      }
      const next = [...prev, { id: ++seqRef.current, text, at: now, key }];
      return next.length > max ? next.slice(next.length - max) : next;
    });
  }, [latest, max]);

  useEffect(() => {
    if (items.length === 0) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setItems((prev) => {
        const kept = prev.filter((it) => {
          if (isStickyRef.current?.(it.text)) return true;
          const life = isErrorNoticeText(it.text) ? errorTtlMs : ttlMs;
          return now - it.at < life;
        });
        return kept.length === prev.length ? prev : kept;
      });
    }, 500);
    return () => window.clearInterval(timer);
  }, [items.length, ttlMs, errorTtlMs]);

  return { items, dismiss: (id: number) => setItems((prev) => prev.filter((it) => it.id !== id)) };
}
