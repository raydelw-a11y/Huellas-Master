/**
 * Routes that hand out the keys answer only the Mac's own page (12/22/2026).
 *
 * The server lets any page read its answers (the published page and the iPhone need that), and a request made on the
 * Mac itself needs no Acceso Privado key. Together that meant any website open in a browser on this Mac could ask
 * GET /api/cloud/setup-link and read the Gemini keys and the GitHub token. Such a route now answers only when the
 * request was made on the Mac, by the page the server itself serves at localhost (or by a tool with no page at all,
 * such as curl) — never by a page of another site, and never from outside, with or without the key.
 */
import type { Request } from 'express';

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;

export function isOwnPageOrLocalTool(req: Pick<Request, 'headers'>, isDirectLocal: boolean): boolean {
  try {
    if (!isDirectLocal) return false;
    const header = (name: string) => {
      const v = req.headers?.[name];
      return (Array.isArray(v) ? v.join(',') : String(v ?? '')).trim().toLowerCase();
    };
    // the address the browser thinks it is talking to: a name of another site that points at this Mac is not the Mac's page
    const host = header('host');
    if (!LOCAL_HOST.test(host)) return false;
    // who made the request: a page says so (Origin on every cross-site request; Sec-Fetch-Site on all of them). The
    // Mac's own page is the one at this very address and port: a page of another local program (another port) is not.
    const origin = header('origin');
    if (origin && origin !== `http://${host}`) return false;
    const site = header('sec-fetch-site');
    if (site && site !== 'same-origin' && site !== 'none') return false;
    return true;
  } catch {
    return false;
  }
}
