/**
 * Voice files GitHub refused (HTTP 413 or 422 on the blob upload). They are remembered by name and size, so a
 * push does not read and send the same bytes again on every tick (a 60 MB voice is an 82 MB request). A file
 * that changed (another size) is tried again at once; the same file is tried again after `retryAfterMs`.
 * Nothing here deletes or changes an audio file, and no other upload waits for a held one.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export const VOICE_REJECT_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

export interface VoiceRejectedEntry {
  name: string;
  size: number;
  status: number;
  /** when GitHub last refused it (epoch ms) */
  at: number;
  message?: string;
}

export interface VoiceRejected {
  /** true while this exact file (name and size) is on hold */
  has(name: string, size: number): boolean;
  /** records a refusal; true when it is news (first refusal, or the hold had expired), so the caller logs it once */
  add(name: string, size: number, status: number, message?: string): boolean;
  /** GitHub took this name after all (another size, or a later try) */
  clear(name: string): void;
  entries(): VoiceRejectedEntry[];
}

/** «GitHub will not take these bytes», as opposed to auth (401/403), rate limit (429) or a server error (5xx). */
export function isPermanentVoiceReject(status: number): boolean {
  return status === 413 || status === 422;
}

export function createVoiceRejected(opts: { file?: string; now?: () => number; retryAfterMs?: number } = {}): VoiceRejected {
  const now = opts.now ?? (() => Date.now());
  const retryAfterMs = opts.retryAfterMs ?? VOICE_REJECT_RETRY_AFTER_MS;
  const held = new Map<string, VoiceRejectedEntry>();
  const keyOf = (name: string, size: number) => `${path.basename(String(name || ''))}|${Math.floor(Number(size) || 0)}`;

  if (opts.file) {
    try {
      const list = JSON.parse(fs.readFileSync(opts.file, 'utf8'));
      for (const e of Array.isArray(list) ? list : []) {
        const name = path.basename(String(e?.name || ''));
        const size = Math.floor(Number(e?.size) || 0);
        const at = Number(e?.at) || 0;
        if (!name || size <= 0 || at <= 0) continue;
        held.set(keyOf(name, size), {
          name, size, at, status: Number(e?.status) || 0,
          ...(typeof e?.message === 'string' && e.message ? { message: e.message.slice(0, 200) } : {}),
        });
      }
    } catch {}
  }

  const save = () => {
    if (!opts.file) return;
    try {
      fs.mkdirSync(path.dirname(opts.file), { recursive: true });
      const tmp = `${opts.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify([...held.values()]));
      fs.renameSync(tmp, opts.file);
    } catch {}
  };

  const live = (e: VoiceRejectedEntry | undefined) => Boolean(e) && now() - (e as VoiceRejectedEntry).at < retryAfterMs;

  return {
    has: (name, size) => live(held.get(keyOf(name, size))),
    add: (name, size, status, message) => {
      const key = keyOf(name, size);
      const news = !live(held.get(key));
      const msg = typeof message === 'string' ? message.trim().slice(0, 200) : '';
      held.set(key, { name: path.basename(String(name || '')), size: Math.floor(Number(size) || 0), status, at: now(), ...(msg ? { message: msg } : {}) });
      save();
      return news;
    },
    clear: (name) => {
      const base = path.basename(String(name || ''));
      let changed = false;
      for (const [key, e] of held) {
        if (e.name === base) {
          held.delete(key);
          changed = true;
        }
      }
      if (changed) save();
    },
    entries: () => [...held.values()],
  };
}
