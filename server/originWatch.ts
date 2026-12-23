/**
 * Which web page is calling the server (12/22/2026).
 *
 * The server answers any page («Access-Control-Allow-Origin: *»), and a request that arrives from this Mac needs no
 * key. So any page open in a browser of the Mac — an advert, a link somebody sent — can call it as if it were the
 * app. A browser says which page a request comes from (Origin; Sec-Fetch-Site and Referer for the requests that
 * carry no Origin), and a page cannot forge that. This reads it and sorts the request:
 *
 *   none       no browser page behind it (curl, the server calling itself, a command) or a same-origin request
 *   own        the app's own page, on this Mac or through the address the request came by
 *   allowed    one of the app's other homes (GitHub Pages, the tunnel, Render, the website)
 *   extension  a browser extension (the app's own one calls from its background and its pages)
 *   blind      a read (GET) from somewhere the browser does not name: a picture, a sound, a link with «noreferrer».
 *              The page behind cannot see the answer, and the app's own homes send these (never refused)
 *   foreign    any other page — or a request addressed to a name that is not the server's (a name of the internet
 *              made to point at this Mac, so that a page of that name looks like «the same site»)
 *
 * In `shadow` nothing is refused: the requests are counted by kind and the foreign pages are listed, so the list of
 * homes can be checked against real use before anything is closed. In `enforce` a foreign request gets 403.
 */
import type { IncomingHttpHeaders } from 'node:http';

export type OriginKind = 'none' | 'own' | 'allowed' | 'extension' | 'blind' | 'foreign';
export interface OriginVerdict {
  kind: OriginKind;
  /** the page's origin as the browser gave it ('' when it gave none) */
  origin: string;
  /** what told: the Origin header, the Referer of a cross-site request with no Origin, or nothing */
  via: 'origin' | 'referer' | 'fetch-site' | 'host' | '';
}

export interface OriginRules {
  /** whole origins, e.g. 'https://raydelw-a11y.github.io' */
  exact: string[];
  /** https hosts by their ending, e.g. '.trycloudflare.com' (a leading dot: subdomains only) */
  httpsHostSuffixes: string[];
  /** the server's own ports on localhost */
  localPorts: number[];
  /** extension ids ('*': any extension) */
  extensionIds: string[];
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function first(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v) ?? '';
}

/** scheme://host[:port], lower-case, default ports dropped; '' when it is not an origin */
export function normalizeOrigin(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 300 || /[\s\0]/.test(s)) return '';
  const ext = /^(chrome-extension|moz-extension|safari-web-extension):\/\/([A-Za-z0-9._-]{1,80})\/?$/.exec(s);
  if (ext) return `${ext[1].toLowerCase()}://${ext[2].toLowerCase()}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  if (u.username || u.password) return '';
  return `${u.protocol}//${u.host.toLowerCase()}`;
}

/** A name only this Mac or its own network can give: localhost, an address in numbers, «name.local», a bare name. */
function isLocalName(hostname: string): boolean {
  const h = String(hostname || '').toLowerCase();
  if (!h) return false;
  if (LOCAL_HOSTS.has(h)) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true;
  if (h.startsWith('[') && h.endsWith(']')) return true;
  if (h.endsWith('.local') && h.length > 6) return true;
  return !h.includes('.');
}

function isHomeHost(hostname: string, rules: OriginRules): boolean {
  const h = String(hostname || '').toLowerCase();
  for (const e of rules.exact) {
    try {
      if (new URL(e).hostname.toLowerCase() === h) return true;
    } catch {}
  }
  for (const suf of rules.httpsHostSuffixes) {
    const x = String(suf || '').toLowerCase();
    if (!x) continue;
    if (x.startsWith('.') ? h.endsWith(x) && h.length > x.length : h === x) return true;
  }
  return false;
}

/** The Host a request is addressed to is one of the server's: a local name, or one of the app's homes. */
export function isOwnHostHeader(hostHeader: string, rules: OriginRules): boolean {
  const raw = String(hostHeader ?? '').trim().toLowerCase();
  if (!raw) return true; // no Host: not a browser
  if (raw.length > 260 || /[\s\0/@]/.test(raw)) return false;
  const hostname = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.replace(/:\d{1,5}$/, '');
  return isLocalName(hostname) || isHomeHost(hostname, rules);
}

function sortOrigin(origin: string, hostHeader: string, rules: OriginRules): OriginKind {
  if (!origin) return 'foreign';
  const ext = /^(?:chrome|moz|safari-web)-extension:\/\/(.+)$/.exec(origin);
  if (ext) return rules.extensionIds.includes('*') || rules.extensionIds.includes(ext[1]) ? 'extension' : 'foreign';
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return 'foreign';
  }
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  if (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname) && rules.localPorts.includes(port)) return 'own';
  // the page was served by this very address, a name of this Mac or of its network: its own page
  const host = String(hostHeader || '').trim().toLowerCase();
  if (host && u.host === host && isLocalName(u.hostname)) return 'own';
  if (rules.exact.some((e) => normalizeOrigin(e) === origin)) return 'allowed';
  if (u.protocol === 'https:') {
    for (const suf of rules.httpsHostSuffixes) {
      const s = String(suf || '').toLowerCase();
      if (!s) continue;
      if (s.startsWith('.') ? u.hostname.endsWith(s) && u.hostname.length > s.length : u.hostname === s) return 'allowed';
    }
  }
  return 'foreign';
}

/** Sorts a request by the page behind it. Never throws. */
export function classifyOrigin(headers: IncomingHttpHeaders, rules: OriginRules, method: string = 'GET'): OriginVerdict {
  try {
    const m = String(method || 'GET').toUpperCase();
    const readOnly = m === 'GET' || m === 'HEAD';
    const host = first(headers.host);
    // addressed to a name that is not the server's: whatever the page says of itself, it is not the app
    if (!isOwnHostHeader(host, rules)) {
      return { kind: 'foreign', origin: `host ${host.replace(/[^\x21-\x7e]/g, '?').slice(0, 100)}`, via: 'host' };
    }
    const rawOrigin = first(headers.origin).trim();
    if (rawOrigin) {
      // «null»: a page with no address of its own (a file, a sandboxed frame) — nobody's home
      if (rawOrigin.toLowerCase() === 'null') return { kind: 'foreign', origin: 'null', via: 'origin' };
      const origin = normalizeOrigin(rawOrigin);
      return { kind: sortOrigin(origin, host, rules), origin: origin || rawOrigin.slice(0, 120), via: 'origin' };
    }
    const site = first(headers['sec-fetch-site'] as any).trim().toLowerCase();
    if (site === 'cross-site' || site === 'same-site') {
      // a link to the app followed from anywhere (a mail, another site) opens the app's own page in its own tab:
      // not a call made by that page
      if (
        readOnly &&
        first(headers['sec-fetch-mode'] as any).trim().toLowerCase() === 'navigate' &&
        first(headers['sec-fetch-dest'] as any).trim().toLowerCase() === 'document'
      ) {
        return { kind: 'none', origin: '', via: '' };
      }
      // a picture, a video or a link of another page: no Origin, but the browser says it crosses, and usually whence
      const ref = normalizeOrigin(first(headers.referer));
      if (ref) {
        const kind = sortOrigin(ref, host, rules);
        return { kind, origin: ref, via: 'referer' };
      }
      // same-site with no Referer says too little to call it foreign (another port of this Mac's own pages)
      if (site !== 'cross-site') return { kind: 'none', origin: '', via: '' };
      // crossing, and the browser names nobody: a read nobody can see the answer of; anything else is a call
      return { kind: readOnly ? 'blind' : 'foreign', origin: '', via: 'fetch-site' };
    }
    return { kind: 'none', origin: '', via: '' };
  } catch {
    return { kind: 'none', origin: '', via: '' };
  }
}

export interface OriginWatchStatus {
  mode: 'off' | 'shadow' | 'enforce';
  since: number;
  counts: Record<OriginKind, number>;
  refused: number;
  /** the app's homes that did call, and how many times */
  homes: Record<string, number>;
  /** the foreign pages seen (the latest 40): who, how many times, and their last request (no query) */
  foreign: Array<{ origin: string; via: string; count: number; lastAt: number; last: string }>;
}

export interface OriginWatch {
  /** Sorts and counts a request. `refuse` is true only in `enforce`, for a foreign page. */
  see(headers: IncomingHttpHeaders, method: string, path: string): OriginVerdict & { refuse: boolean };
  status(): OriginWatchStatus;
}

export function makeOriginWatch(opts: {
  rules: OriginRules;
  mode: 'off' | 'shadow' | 'enforce';
  now?: () => number;
  /** one line per foreign page, at most once every `noticeEveryMs` */
  onForeign?: (line: string) => void;
  noticeEveryMs?: number;
}): OriginWatch {
  const now = opts.now || Date.now;
  const mode = opts.mode === 'enforce' || opts.mode === 'off' ? opts.mode : 'shadow';
  const noticeEveryMs = Math.max(0, Number(opts.noticeEveryMs ?? 3_600_000) || 0);
  const since = now();
  const counts: Record<OriginKind, number> = { none: 0, own: 0, allowed: 0, extension: 0, blind: 0, foreign: 0 };
  let refused = 0;
  // (a caller that keeps changing its name must not fill the log: 20 lines a minute at most)
  let minuteStart = -Infinity;
  let minuteLines = 0;
  const homes = new Map<string, number>();
  const foreign = new Map<string, { origin: string; via: string; count: number; lastAt: number; last: string; noticedAt: number }>();
  const clean = (s: string, max: number) => String(s ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, max);
  return {
    see(headers, method, path) {
      if (mode === 'off') return { kind: 'none', origin: '', via: '', refuse: false };
      const v = classifyOrigin(headers, opts.rules, method);
      counts[v.kind]++;
      if (v.kind === 'own' || v.kind === 'allowed' || v.kind === 'extension') {
        if (homes.has(v.origin) || homes.size < 40) homes.set(v.origin, (homes.get(v.origin) || 0) + 1);
        return { ...v, refuse: false };
      }
      if (v.kind !== 'foreign') return { ...v, refuse: false };
      const t = now();
      const key = `${v.origin}|${v.via}`;
      // the request without its query: the query can carry a path or a key
      const last = `${clean(method, 8)} ${clean(String(path ?? '').split('?')[0], 120)}`;
      let rec = foreign.get(key);
      if (!rec) {
        if (foreign.size >= 40) foreign.delete(foreign.keys().next().value as string);
        rec = { origin: clean(v.origin, 120), via: v.via, count: 0, lastAt: 0, last: '', noticedAt: -Infinity };
        foreign.set(key, rec);
      }
      rec.count++;
      rec.lastAt = t;
      rec.last = last;
      const refuse = mode === 'enforce';
      if (refuse) refused++;
      if (t - minuteStart >= 60_000 || t < minuteStart) {
        minuteStart = t;
        minuteLines = 0;
      }
      if (opts.onForeign && t - rec.noticedAt >= noticeEveryMs && minuteLines < 20) {
        minuteLines++;
        rec.noticedAt = t;
        try {
          opts.onForeign(
            `[OriginWatch] ${refuse ? 'RECHAZADA' : 'aviso, no se bloquea'}: petición de una página ajena ` +
              `(${rec.origin || 'sin origen'}, por ${v.via}) → ${last}`
          );
        } catch {}
      }
      return { ...v, refuse };
    },
    status() {
      return {
        mode,
        since,
        counts: { ...counts },
        refused,
        homes: Object.fromEntries(homes),
        foreign: [...foreign.values()].map(({ noticedAt: _n, ...r }) => r),
      };
    },
  };
}
