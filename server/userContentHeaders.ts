/**
 * What users (or any caller) put on the disk is never run as a page of the server (12/22/2026).
 *
 * Three uploads keep the file with whatever extension the caller sends, and the server serves those folders
 * (/assets, /tts-files, /viral-clips-media) and the documentaries' folders (/api/flow/serve-folder-file) from its own
 * address. An uploaded «x.html» was therefore a page of the app: its script could read what the app keeps in the
 * browser and ask the server for anything as «the Mac's own page» — the keys' link included.
 *
 * Every answer from those places now carries «Content-Security-Policy: sandbox». A browser that opens one of them as
 * a page gives it no scripts and an address of its own, apart from the app's. It changes nothing for a file used as
 * what it is: a sound, a video or an image in the page, a JSON read by the page (the header only counts for a document
 * that is opened). A PDF is left alone: it runs no script of the page, and a sandboxed viewer may refuse to show it.
 */
import type { RequestHandler } from 'express';

export const USER_CONTENT_PREFIXES = ['/assets/', '/tts-files/', '/viral-clips-media/', '/api/flow/serve-folder-file'];

/** Does this request ask for something out of the folders that hold uploaded or downloaded files? (path as it came) */
export function isUserContentPath(rawPath: unknown): boolean {
  // (decided on the path without capitals: the server finds its routes and its files ignoring them)
  const p = String(rawPath || '').toLowerCase();
  return USER_CONTENT_PREFIXES.some((prefix) => p.startsWith(prefix) || p === prefix.replace(/\/$/, ''));
}

function looksLikePdf(name: unknown): boolean {
  return /\.pdf$/i.test(String(name || '').split(/[?#]/)[0].trim());
}

export function makeUserContentHeaders(): RequestHandler {
  return (req, res, next) => {
    try {
      if (isUserContentPath(req.path)) {
        const asked = req.path.toLowerCase().startsWith('/api/flow/serve-folder-file') ? (req.query as any)?.filePath : req.path;
        if (!looksLikePdf(asked)) res.setHeader('Content-Security-Policy', 'sandbox');
      }
    } catch {}
    next();
  };
}
