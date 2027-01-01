/**
 * Tracks a stable content-derived version integer of the ACTUAL served frontend bundle (`dist/index.html`)
 * so `/api/version` (`codeMtimeMs`) ONLY changes when the served frontend bytes genuinely change —
 * never on backend-only commits, never on `touch`/copy, never mid-build, and never across server restarts
 * with identical served bytes (Skeptic 0101-140209).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ServedBundleVersionOptions {
  rootDir: string;
  isProduction?: boolean;
}

export function hashToStableVersionInt(sha256Hex: string): number {
  // 12 hex chars = 48 bits (< Number.MAX_SAFE_INTEGER = 53 bits), strictly positive (>= 1).
  const n = parseInt(sha256Hex.slice(0, 12), 16);
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
}

export class ServedBundleVersionTracker {
  private readonly servedHtmlFile: string;
  private lastStatStamp = '';
  private lastVersion = 0;

  constructor(opts: ServedBundleVersionOptions) {
    // Production Express serves ONLY `dist/index.html` (server.ts: express.static(distPath) + sendFile(dist/index.html)).
    // Never fall back to `docs/index.html` so a mid-build replacement can never flip versions back and forth.
    this.servedHtmlFile = path.join(opts.rootDir, 'dist', 'index.html');
  }

  readVersion(): number {
    try {
      const st = fs.statSync(this.servedHtmlFile);
      if (!st.isFile() || st.size === 0) return this.lastVersion;
      const statStamp = `${st.mtimeMs}:${st.size}`;
      if (statStamp === this.lastStatStamp && this.lastVersion > 0) {
        return this.lastVersion;
      }
      const bytes = fs.readFileSync(this.servedHtmlFile);
      if (bytes.length === 0) return this.lastVersion;
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      this.lastStatStamp = statStamp;
      this.lastVersion = hashToStableVersionInt(sha256);
      return this.lastVersion;
    } catch {
      // Transient mid-build ENOENT/rename: keep last good version so open tabs never spuriously reload.
      return this.lastVersion;
    }
  }
}
