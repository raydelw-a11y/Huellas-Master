/**
 * A clip whose file macOS left only in iCloud (to save disk space) cannot be read at once: the server asks
 * iCloud for it and answers 503 "retry in 3 s". A <video>/<audio> element gives up on that answer and the
 * clip looks empty. This watches every media element of the page: when one that points at a documentary
 * file fails and the server says the file is still coming down from iCloud, it shows a small notice and
 * loads the same file again every few seconds until it arrives (playing it if the user had pressed play).
 */

const RETRY_PARAM = 'icloudRetry';
const RETRY_EVERY_MS = 3000;
const GIVE_UP_AFTER_MS = 5 * 60_000;

type RetryState = { startedAt: number; timer: number | null; wantsPlay: boolean; baseSrc: string };

let noticeEl: HTMLDivElement | null = null;
const waiting = new Set<HTMLMediaElement>();

function refreshNotice(): void {
  if (typeof document === 'undefined') return;
  if (waiting.size === 0) {
    noticeEl?.remove();
    noticeEl = null;
    return;
  }
  if (!noticeEl) {
    noticeEl = document.createElement('div');
    noticeEl.setAttribute('role', 'status');
    noticeEl.style.cssText =
      'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483000;' +
      'background:rgba(15,23,42,.95);color:#e2e8f0;border:1px solid rgba(56,189,248,.5);' +
      'border-radius:12px;padding:8px 14px;font:600 12px system-ui,sans-serif;' +
      'box-shadow:0 8px 24px rgba(0,0,0,.4);pointer-events:none';
    document.body.appendChild(noticeEl);
  }
  noticeEl.textContent =
    waiting.size === 1
      ? '☁️ Bajando el clip de iCloud… se reproduce solo al llegar'
      : `☁️ Bajando ${waiting.size} clips de iCloud…`;
}

function isDocumentaryMediaUrl(src: string): boolean {
  return /serve-folder-file/.test(src);
}

function withoutRetryParam(src: string): string {
  try {
    const u = new URL(src, window.location.href);
    u.searchParams.delete(RETRY_PARAM);
    return u.toString();
  } catch {
    return src;
  }
}

function withRetryParam(src: string): string {
  try {
    const u = new URL(src, window.location.href);
    u.searchParams.set(RETRY_PARAM, String(Date.now()));
    return u.toString();
  } catch {
    return src;
  }
}

/** Asks the server for the first byte only: 503 means "still coming down from iCloud". */
async function serverSaysStillDownloading(src: string): Promise<boolean> {
  try {
    const res = await fetch(withRetryParam(src), { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
    try { await res.body?.cancel(); } catch {}
    return res.status === 503;
  } catch {
    return false;
  }
}

export function installIcloudMediaRetry(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  if ((window as any).__icloudMediaRetryInstalled) return;
  (window as any).__icloudMediaRetryInstalled = true;

  const states = new WeakMap<HTMLMediaElement, RetryState>();

  const finish = (el: HTMLMediaElement) => {
    const st = states.get(el);
    if (st?.timer) window.clearTimeout(st.timer);
    states.delete(el);
    if (waiting.delete(el)) refreshNotice();
  };

  // A play pressed while the file is missing is remembered, so it plays once the file arrives.
  document.addEventListener(
    'play',
    (ev) => {
      const el = ev.target;
      if (el instanceof HTMLMediaElement && states.has(el)) states.get(el)!.wantsPlay = true;
    },
    true
  );

  document.addEventListener(
    'loadeddata',
    (ev) => {
      const el = ev.target;
      if (!(el instanceof HTMLMediaElement)) return;
      const st = states.get(el);
      if (!st) return;
      const wantsPlay = st.wantsPlay;
      finish(el);
      if (wantsPlay) el.play().catch(() => {});
    },
    true
  );

  // Media "error" does not bubble, so it is caught on the way down.
  document.addEventListener(
    'error',
    (ev) => {
      const el = ev.target;
      if (!(el instanceof HTMLMediaElement)) return;
      const src = el.getAttribute('src') || '';
      if (!src || !isDocumentaryMediaUrl(src)) return;

      const baseSrc = withoutRetryParam(src);
      let st = states.get(el);
      if (st && st.baseSrc !== baseSrc) {
        finish(el);
        st = undefined;
      }
      if (!st) {
        st = { startedAt: Date.now(), timer: null, wantsPlay: !el.paused || el.autoplay, baseSrc };
        states.set(el, st);
      }
      if (st.timer) return;
      if (Date.now() - st.startedAt > GIVE_UP_AFTER_MS) {
        finish(el);
        return;
      }
      const state = st;
      void serverSaysStillDownloading(src).then((stillComing) => {
        if (states.get(el) !== state) return;
        if (!stillComing) {
          finish(el);
          return;
        }
        waiting.add(el);
        refreshNotice();
        state.timer = window.setTimeout(() => {
          state.timer = null;
          // The element may have been given another clip or left the page meanwhile.
          if (!el.isConnected || (el.getAttribute('src') || '') !== src) {
            finish(el);
            return;
          }
          const next = withRetryParam(src);
          el.setAttribute('src', next);
          el.load();
        }, RETRY_EVERY_MS);
      });
    },
    true
  );
}
