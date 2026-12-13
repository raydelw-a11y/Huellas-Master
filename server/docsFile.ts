/**
 * Safe reading and writing of the live documentaries file (sync plan, phase P0.2).
 *
 * - A read that fails (a file half-written by git, conflict markers, a missing file) never turns into
 *   an empty list: it is retried once, then the last good parse is used and the file is marked
 *   "degraded". While degraded, writes are refused, so an old copy never overwrites whatever is on
 *   disk, and the refused writes go to the not-saved log instead of being lost.
 * - Writes use writeAtomicDurable: temp file, fsync, rename, then fsync of the directory.
 *
 * Pure module: no imports from server.ts, so it can be tested on its own.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type DocsHealth = 'ok' | 'degraded';
export type DocsReadSource = 'disk' | 'last-good' | 'backup' | 'missing';

export interface DocsReadResult {
  list: any[];
  health: DocsHealth;
  source: DocsReadSource;
  error?: string;
}

/** Root folder for the server's own data (backups, not-saved log, later the store). Outside git and iCloud. */
export function getHuellasStoreRoot(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = String(env.HUELLAS_STORE_DIR || '').trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster');
}

export function sleepSync(ms: number) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

let durableWriteSeq = 0;

/**
 * Writes every byte or throws. fs.writeSync may write fewer bytes than asked without throwing (a disk that fills
 * mid-write, a file-size limit); the remainder is retried, and a write that makes no progress is an ENOSPC.
 */
export function writeAllSync(fd: number, data: Buffer) {
  let off = 0;
  while (off < data.length) {
    const n = fs.writeSync(fd, data, off, data.length - off);
    if (!(n > 0)) {
      const err = new Error(`ENOSPC: no space left on device (escritura incompleta: ${off} de ${data.length} bytes)`) as NodeJS.ErrnoException;
      err.code = 'ENOSPC';
      throw err;
    }
    off += n;
  }
}

/** Temp file + fsync + rename + fsync of the directory. The target is either the old or the new content, never a mix. */
export function writeAtomicDurable(targetPath: string, content: string | Buffer) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `${path.basename(targetPath)}.tmp.${process.pid}.${Date.now()}.${++durableWriteSeq}`
  );
  const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  try {
    const fd = fs.openSync(tmpPath, 'w');
    try {
      writeAllSync(fd, data);
      fs.fsyncSync(fd);
      // Never rename a short file over a good one.
      if (fs.fstatSync(fd).size !== data.length) {
        const err = new Error(`escritura incompleta de ${targetPath}`) as NodeJS.ErrnoException;
        err.code = 'ENOSPC';
        throw err;
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  try {
    const dirFd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Some file systems refuse fsync on a directory; the rename already happened.
  }
}

interface ParseAttempt {
  ok: boolean;
  list?: any[];
  text?: string;
  missing?: boolean;
  error?: string;
  fingerprint?: string;
}

export interface DocsFileGuardOptions {
  /** Wait before the single retry of a failed read (default 150 ms). */
  retryDelayMs?: number;
  /** With no good copy yet (first read after boot), keep retrying for this long (default 5000 ms). */
  bootRetryMs?: number;
  /** Text of the newest backup, used read-only when the file cannot be read at boot. */
  loadNewestBackupText?: () => string | null;
  /** True when backups exist (a missing file is then an accident, not a fresh install). */
  hasAnyBackup?: () => boolean;
  log?: (message: string) => void;
  now?: () => number;
  /**
   * Bounded degraded mode (default off). With a last good copy in memory, an unreadable file is healed: its
   * bytes are copied to `foreignDir` (kept, never deleted) and the last good copy is written back. Git conflict
   * markers heal at once (a deploy rebase put them there); other parse errors after this settle time (a
   * half-written file usually becomes whole within seconds). Only the last good copy read or written by this
   * process is ever written back, never a backup.
   */
  healAfterMs?: number;
  /** Where the unreadable bytes are kept when healing (default: next to the file). */
  foreignDir?: string;
  /** Called once per episode when the file stays unreadable for `alertAfterMs` (default 10 s). */
  onAlert?: (info: { error: string; sinceMs: number; healed: boolean }) => void;
  alertAfterMs?: number;
  /** True while git is merging, rebasing or cherry-picking in the checkout that holds the file: no heal then. */
  isGitOperationInProgress?: () => boolean;
}

/**
 * Keeps the last good parse of the documentaries file and decides what a read returns when the
 * file cannot be parsed. One instance per file.
 */
export class DocsFileGuard {
  private lastGoodText: string | null = null;
  private healthState: DocsHealth = 'ok';
  private degradedSinceMs = 0;
  private lastErrorText = '';
  private lastFailedFingerprint = '';
  private lastLoggedAtMs = 0;
  private alertedThisEpisode = false;
  private healsCount = 0;
  private lastHealAttemptMs = 0;
  private lastKeptFingerprint = '';
  private lastSourceState: DocsReadSource = 'disk';
  /** The newest backup, read once (undefined = not read yet). */
  private backupTextCache: string | null | undefined = undefined;

  constructor(
    private readonly filePath: string,
    private readonly opts: DocsFileGuardOptions = {}
  ) {}

  get health(): DocsHealth {
    return this.healthState;
  }

  get degradedSince(): number {
    return this.degradedSinceMs;
  }

  get lastError(): string {
    return this.lastErrorText;
  }

  /** How many times this process wrote the last good copy back over an unreadable file. */
  get heals(): number {
    return this.healsCount;
  }

  /** Writes are allowed only while the last read of the file succeeded. */
  canWrite(): boolean {
    return this.healthState === 'ok';
  }

  /** After a successful write the written text is the new last good copy. */
  noteWritten(text: string) {
    this.lastGoodText = text;
    this.markOk();
  }

  /** Where the last read came from ('backup' = an old backup served read-only at boot). */
  get lastSource(): DocsReadSource {
    return this.lastSourceState;
  }

  read(): DocsReadResult {
    const r = this.readInner();
    this.lastSourceState = r.source;
    return r;
  }

  private readInner(): DocsReadResult {
    // A file that already failed is not read or parsed again until its size or mtime changes.
    if (this.healthState === 'degraded' && this.lastFailedFingerprint) {
      const fp = this.fingerprintNow();
      if (fp === this.lastFailedFingerprint) {
        return this.fallback({ ok: false, error: this.lastErrorText || 'unreadable', fingerprint: fp, missing: fp === 'missing' });
      }
    }
    const first = this.attempt();
    if (first.ok) return this.accept(first);

    // A file that already failed and has not changed since gives the same result: no new wait.
    const unchangedFailure = Boolean(first.fingerprint) && first.fingerprint === this.lastFailedFingerprint;
    if (!unchangedFailure) {
      if (this.lastGoodText === null) {
        const deadline = this.now() + Math.max(0, this.opts.bootRetryMs ?? 5000);
        let retry = first;
        while (!retry.ok && this.now() < deadline) {
          sleepSync(250);
          retry = this.attempt();
        }
        if (retry.ok) return this.accept(retry);
        return this.fallback(retry);
      }
      sleepSync(this.opts.retryDelayMs ?? 150);
      const second = this.attempt();
      if (second.ok) return this.accept(second);
      return this.fallback(second);
    }
    return this.fallback(first);
  }

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private log(message: string) {
    (this.opts.log || ((m: string) => console.error(m)))(message);
  }

  private markOk() {
    if (this.healthState !== 'ok') {
      this.log(`[DocsFile] ${path.basename(this.filePath)} readable again; saving resumes.`);
    }
    this.healthState = 'ok';
    this.degradedSinceMs = 0;
    this.lastErrorText = '';
    this.lastFailedFingerprint = '';
    this.alertedThisEpisode = false;
  }

  private accept(attempt: ParseAttempt): DocsReadResult {
    this.lastGoodText = attempt.text as string;
    this.markOk();
    return { list: attempt.list as any[], health: 'ok', source: 'disk' };
  }

  private fallback(attempt: ParseAttempt): DocsReadResult {
    this.lastFailedFingerprint = attempt.fingerprint || '';
    const error = attempt.error || 'unreadable';

    // First read ever, file missing and no backups anywhere: a fresh install, not an accident.
    if (
      attempt.missing &&
      this.lastGoodText === null &&
      !(this.opts.hasAnyBackup ? this.opts.hasAnyBackup() : false)
    ) {
      return { list: [], health: 'ok', source: 'missing' };
    }

    if (this.healthState !== 'degraded') {
      this.healthState = 'degraded';
      this.degradedSinceMs = this.now();
    }
    this.lastErrorText = error;
    const nowMs = this.now();
    if (nowMs - this.lastLoggedAtMs > 60000) {
      this.lastLoggedAtMs = nowMs;
      this.log(
        `[DocsFile] ${path.basename(this.filePath)} cannot be read (${error}). Using the last good copy; saving is paused until the file is readable.`
      );
    }

    if (this.lastGoodText !== null) {
      const healAfter = this.opts.healAfterMs;
      // Never while git is half-way through a merge, rebase or cherry-pick (the file is git's work then), and at
      // most one attempt a minute (a failing write-back must not copy 9 MB on every read).
      const gitBusy = this.opts.isGitOperationInProgress ? this.opts.isGitOperationInProgress() : false;
      const mayTry = nowMs - this.lastHealAttemptMs >= 60000 || this.lastHealAttemptMs === 0;
      if (healAfter !== undefined && !gitBusy && mayTry) {
        const markers = error === 'git conflict markers';
        if (markers || nowMs - this.degradedSinceMs >= healAfter) {
          this.lastHealAttemptMs = nowMs;
          const since = this.degradedSinceMs;
          if (this.heal(error)) {
            if (!markers && nowMs - since >= (this.opts.alertAfterMs ?? 10000)) {
              this.opts.onAlert?.({ error, sinceMs: since, healed: true });
            }
            return { list: JSON.parse(this.lastGoodText), health: 'ok', source: 'last-good', error };
          }
        }
      }
      this.maybeAlert(error, nowMs);
      return { list: JSON.parse(this.lastGoodText), health: 'degraded', source: 'last-good', error };
    }
    this.maybeAlert(error, nowMs);
    if (this.backupTextCache === undefined) {
      this.backupTextCache = this.opts.loadNewestBackupText ? this.opts.loadNewestBackupText() : null;
    }
    const backupText = this.backupTextCache;
    if (backupText) {
      try {
        const parsed = JSON.parse(backupText);
        if (Array.isArray(parsed)) {
          return { list: parsed, health: 'degraded', source: 'backup', error };
        }
      } catch {}
    }
    return { list: [], health: 'degraded', source: 'missing', error };
  }

  private maybeAlert(error: string, nowMs: number) {
    if (this.alertedThisEpisode || !this.opts.onAlert) return;
    if (nowMs - this.degradedSinceMs < (this.opts.alertAfterMs ?? 10000)) return;
    this.alertedThisEpisode = true;
    try {
      this.opts.onAlert({ error, sinceMs: this.degradedSinceMs, healed: false });
    } catch {}
  }

  /** Keeps the unreadable bytes in foreignDir and writes the last good copy back. Returns true when it worked. */
  private heal(error: string): boolean {
    if (this.lastGoodText === null) return false;
    try {
      const fp = this.fingerprintNow();
      if (fs.existsSync(this.filePath) && fp !== this.lastKeptFingerprint) {
        const dir = this.opts.foreignDir || path.dirname(this.filePath);
        fs.mkdirSync(dir, { recursive: true });
        const kept = path.join(
          dir,
          `${path.basename(this.filePath)}.unreadable-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}`
        );
        fs.copyFileSync(this.filePath, kept);
        this.lastKeptFingerprint = fp;
        this.log(`[DocsFile] Unreadable file kept as ${kept} (${error}).`);
      }
      writeAtomicDurable(this.filePath, this.lastGoodText);
      this.healsCount++;
      this.log(
        `[DocsFile] ${path.basename(this.filePath)} was unreadable for too long; the last good copy was written back.`
      );
      this.markOk();
      return true;
    } catch (err: any) {
      this.log(`[DocsFile] Could not write the last good copy back: ${err?.message || err}`);
      return false;
    }
  }

  private fingerprintNow(): string {
    try {
      const st = fs.statSync(this.filePath);
      return `${st.size}:${Math.floor(st.mtimeMs)}`;
    } catch {
      return 'missing';
    }
  }

  private attempt(): ParseAttempt {
    let fingerprint = '';
    try {
      const st = fs.statSync(this.filePath);
      fingerprint = `${st.size}:${Math.floor(st.mtimeMs)}`;
    } catch {
      return { ok: false, missing: true, error: 'file missing', fingerprint: 'missing' };
    }
    let text: string;
    try {
      text = fs.readFileSync(this.filePath, 'utf8');
    } catch (err: any) {
      return { ok: false, error: `read failed: ${err?.message || err}`, fingerprint };
    }
    try {
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) return { ok: false, error: 'not a list', fingerprint };
      return { ok: true, list: parsed, text, fingerprint };
    } catch (err: any) {
      if (/^(?:<{7} |={7}$|>{7} )/m.test(text)) {
        return { ok: false, error: 'git conflict markers', fingerprint };
      }
      return { ok: false, error: `invalid JSON: ${err?.message || err}`, fingerprint };
    }
  }
}

/** What one not-saved append did: `ok:false` when the body was kept nowhere on disk (the caller keeps it, §9.6). */
export interface NotSavedWrite {
  ok: boolean;
  /** the day's jsonl file, or null when nothing could be written */
  file: string | null;
  /** byte offset of the line in `file` */
  offset: number;
  /** bytes of the line (or of the line that could not be written) */
  bytes: number;
  /** past the daily cap only the metadata was written */
  bodyOmitted: boolean;
  error?: string;
}

/** One line of not-saved/index-YYYY-MM-DD.jsonl: metadata only, so the conflicts view never parses bodies (J26). */
export interface NotSavedIndexLine {
  at: number;
  reason: string;
  docId?: string;
  route?: string;
  bytes: number;
  file: string | null;
  offset: number;
}

/** Past this many bytes a day, not-saved/<day>.jsonl keeps only metadata (a stuck server must not fill the disk). */
const NOT_SAVED_DAY_CAP = 200 * 1024 * 1024;

/** A not-saved value of a top-level key that the writer removed. */
export const NOT_SAVED_REMOVED = Object.freeze({ $removed: true });

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** not-saved/latest/<docId>.json: the newest refused value of each top-level key of a doc (merged, atomic; J16). */
function mergeLatestNotSaved(
  root: string,
  entry: { reason: string; route?: string; docId?: string; body?: unknown; patchKeys?: string[]; changed?: Record<string, unknown> },
  at: string
) {
  const docId = typeof entry.docId === 'string' ? entry.docId : '';
  if (!docId) return;
  let values: Record<string, unknown> | null = null;
  if (isPlainRecord(entry.changed)) {
    values = entry.changed;
  } else if (isPlainRecord(entry.body)) {
    const body = entry.body;
    const named = entry.patchKeys?.length ? entry.patchKeys : Array.isArray(body._patchKeys) && body._patchKeys.length ? (body._patchKeys as unknown[]) : null;
    const keys = (named || Object.keys(body)).filter((k): k is string => typeof k === 'string' && k !== 'rev' && !k.startsWith('_'));
    values = {};
    for (const k of keys) if (k in body && body[k] !== undefined) values[k] = body[k];
  }
  if (!values || !Object.keys(values).length) return;
  const dir = path.join(root, 'not-saved', 'latest');
  const file = path.join(dir, `${encodeURIComponent(docId).slice(0, 180)}.json`);
  let cur: { docId: string; updatedAt?: string; keys: Record<string, unknown> } = { docId, keys: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (isPlainRecord(parsed) && isPlainRecord(parsed.keys)) cur = { docId, keys: parsed.keys };
  } catch {}
  for (const [k, value] of Object.entries(values)) {
    cur.keys[k] = { at, reason: entry.reason, ...(entry.route ? { route: entry.route } : {}), value };
  }
  cur.updatedAt = at;
  writeAtomicDurable(file, JSON.stringify(cur, null, 2));
}

/**
 * Appends a write that could not be saved to the not-saved log (<root>/not-saved/<day>.jsonl, UTC day), plus a
 * compact index line (not-saved/index-<day>.jsonl) and the newest refused value per (doc, top-level key) in
 * not-saved/latest/<docId>.json, which is written whatever the daily cap. Never throws: the result says whether
 * the body is on disk (`ok`), so the caller can keep it in memory when it is not (J2, J16, J26).
 */
export function appendNotSaved(
  entry: { reason: string; route?: string; docId?: string; body?: unknown; patchKeys?: string[]; changed?: Record<string, unknown> },
  root: string = getHuellasStoreRoot()
): NotSavedWrite {
  const atMs = Date.now();
  const at = new Date(atMs).toISOString();
  const day = at.slice(0, 10);
  const dir = path.join(root, 'not-saved');
  const file = path.join(dir, `${day}.jsonl`);
  let result: NotSavedWrite;
  let bytes = 0;
  let bodyOmitted = false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    let offset = 0;
    try {
      offset = fs.statSync(file).size;
    } catch {}
    bodyOmitted = offset > NOT_SAVED_DAY_CAP;
    const line = bodyOmitted
      ? JSON.stringify({ at, reason: entry.reason, route: entry.route, docId: entry.docId, bodyOmitted: true })
      : JSON.stringify({ at, ...entry });
    const data = `${line}\n`;
    bytes = Buffer.byteLength(data, 'utf8');
    fs.appendFileSync(file, data, 'utf8');
    result = { ok: !bodyOmitted, file, offset, bytes, bodyOmitted };
  } catch (err: any) {
    console.error('[DocsFile] could not write the not-saved log:', err?.message || err);
    result = { ok: false, file: null, offset: 0, bytes, bodyOmitted, error: String(err?.code ? `${err.code}: ${err.message}` : err?.message || err) };
  }
  try {
    const index: NotSavedIndexLine = {
      at: atMs,
      reason: entry.reason,
      ...(entry.docId ? { docId: entry.docId } : {}),
      ...(entry.route ? { route: entry.route } : {}),
      bytes: result.bytes,
      file: result.file,
      offset: result.offset,
    };
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `index-${day}.jsonl`), `${JSON.stringify(index)}\n`, 'utf8');
  } catch {}
  try {
    mergeLatestNotSaved(root, entry, at);
  } catch (err: any) {
    console.error('[DocsFile] could not write not-saved/latest:', err?.message || err);
  }
  return result;
}

/** The not-saved index lines since `sinceMs`, newest first, at most `limit` (reads index files only, never bodies). */
export function readNotSavedIndex(root: string, opts: { sinceMs: number; limit: number }): NotSavedIndexLine[] {
  const dir = path.join(root, 'not-saved');
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((f) => /^index-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
  } catch {
    return [];
  }
  names.sort().reverse();
  const sinceDay = new Date(Number.isFinite(opts.sinceMs) ? opts.sinceMs : 0).toISOString().slice(0, 10);
  const limit = Math.max(0, Math.floor(opts.limit));
  const out: NotSavedIndexLine[] = [];
  for (const name of names) {
    if (out.length >= limit) break;
    if (name.slice(6, 16) < sinceDay) break;
    let rows: string[] = [];
    try {
      rows = fs.readFileSync(path.join(dir, name), 'utf8').split('\n');
    } catch {
      continue;
    }
    for (let i = rows.length - 1; i >= 0 && out.length < limit; i--) {
      if (!rows[i]) continue;
      try {
        const l = JSON.parse(rows[i]);
        if (isPlainRecord(l) && typeof l.at === 'number' && l.at >= opts.sinceMs) out.push(l as unknown as NotSavedIndexLine);
      } catch {}
    }
  }
  return out;
}

/** One refused write as kept in memory: metadata; `body` only when it is on disk nowhere (J2). */
export interface NotSavedRingEntry {
  at: number;
  reason: string;
  docId?: string;
  route?: string;
  bytes: number;
  file: string | null;
  body?: string;
}

/**
 * The last refused writes in memory (shared by the store and the server; /api/status and the conflicts view). Only
 * entries whose append failed keep their body, up to `maxBodyBytes` in total: past it the oldest bodies are dropped
 * first and their metadata kept.
 */
export class NotSavedRing {
  private items: NotSavedRingEntry[] = [];
  private bodySizes = new Map<NotSavedRingEntry, number>();
  private bodyTotal = 0;
  private readonly max: number;
  private readonly maxBodyBytes: number;

  constructor(opts: { max?: number; maxBodyBytes?: number } = {}) {
    this.max = Math.max(1, opts.max ?? 200);
    this.maxBodyBytes = Math.max(0, opts.maxBodyBytes ?? 64 * 1024 * 1024);
  }

  push(entry: NotSavedRingEntry) {
    const e: NotSavedRingEntry = { ...entry };
    if (typeof e.body === 'string') {
      const size = Buffer.byteLength(e.body, 'utf8');
      this.bodySizes.set(e, size);
      this.bodyTotal += size;
    } else delete e.body;
    this.items.push(e);
    while (this.items.length > this.max) this.dropBody(this.items.shift()!);
    for (let i = 0; i < this.items.length && this.bodyTotal > this.maxBodyBytes; i++) this.dropBody(this.items[i]);
  }

  private dropBody(e: NotSavedRingEntry) {
    const size = this.bodySizes.get(e);
    if (size === undefined) return;
    this.bodySizes.delete(e);
    this.bodyTotal -= size;
    delete e.body;
  }

  entries(): ReadonlyArray<NotSavedRingEntry> {
    return this.items.slice();
  }

  get bodyBytes(): number {
    return this.bodyTotal;
  }
}

const CLIENT_LOCAL_AUDIO_FIELDS = ['masterAudioUrl', 'audioTracks', 'sunoTracks'] as const;

/**
 * The PUT reply is the stored doc (after the guards), so a stale tab catches up with what was really
 * saved. Exception: the three audio containers. When they differ from what the tab sent only because
 * the portability sanitizer removed tab-local audio (a fresh Suno data: URL, a tts-folder track, a
 * non-portable URL), the tab's own value is echoed back, so the tab keeps playing it and no effect
 * re-writes it in a loop. When a guard changed them for another reason, the stored value is sent.
 */
export function replyWithClientLocalAudio(
  sentDoc: any,
  storedDoc: any,
  sanitizeAudio: (doc: any) => any
): any {
  if (!storedDoc || typeof storedDoc !== 'object') return storedDoc;
  if (!sentDoc || typeof sentDoc !== 'object') return storedDoc;
  let sanitizedSent: any;
  try {
    sanitizedSent = sanitizeAudio({ ...sentDoc });
  } catch {
    return storedDoc;
  }
  const reply = { ...storedDoc };
  for (const field of CLIENT_LOCAL_AUDIO_FIELDS) {
    if (!(field in sentDoc)) continue;
    const sentJson = JSON.stringify(sentDoc[field] ?? null);
    const storedJson = JSON.stringify(storedDoc[field] ?? null);
    if (sentJson === storedJson) continue;
    const sanitizedJson = JSON.stringify(sanitizedSent?.[field] ?? null);
    if (sanitizedJson === storedJson) {
      reply[field] = sentDoc[field];
    }
  }
  return reply;
}
