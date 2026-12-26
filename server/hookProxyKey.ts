/**
 * The name of a scene's small copy for the gancho's preview. iCloud gives a file back with its date in whole seconds (and
 * its accents may come in the other Unicode form), so neither the thousandths nor the form are part of the name.
 */
import crypto from 'node:crypto';

const nameOf = (stamp: string) => crypto.createHash('sha1').update(stamp).digest('hex').slice(0, 20);

export function hookProxyKey(file: string, mtimeMs: number, size: number): string {
  return nameOf(`${file.normalize('NFC')}|${Math.floor(mtimeMs / 1000)}|${size}`);
}

/** The name a copy made before 12/26/2026 has (with the thousandths of its scene's date), when it is one of `made`. */
export function oldHookProxyKey(file: string, mtimeMs: number, size: number, made: ReadonlySet<string>): string | null {
  if (made.size === 0) return null;
  const second = Math.floor(mtimeMs / 1000) * 1000;
  for (const name of new Set([file, file.normalize('NFC'), file.normalize('NFD')])) {
    for (let ms = 0; ms <= 1000; ms++) {
      const key = nameOf(`${name}|${second + ms}|${size}`);
      if (made.has(key)) return key;
    }
  }
  return null;
}
