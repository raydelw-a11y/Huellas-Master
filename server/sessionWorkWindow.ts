// Dedicated background Chrome work window per session (12/27/2026).
// Raydel's rules (12/26/2026):
// 1. «haz que no me tenga que preguntar cada vez para hacer debug al navegador» — never open raw CDP WebSockets
//    to Chrome's :9222 / DevToolsActivePort from ad-hoc scripts. Route through :4200 + the Huellas Chrome extension.
// 2. «que el manager use la misma ventana para todas sus pestañas cuando esté publicando» — one single normal
//    background Chrome window per owner (e.g. `smm`, `video-auditor`), all tabs opened inside that same windowId
//    with `active: false`, closed cleanly when done, never touching Raydel's window or Google Flow.

export const SESSION_WORK_WINDOW_DEFAULT_OWNER = 'smm';
export const SESSION_WORK_WINDOW_DEFAULT_TIMEOUT_MS = 20_000;
export const SESSION_WORK_WINDOW_MAX_TIMEOUT_MS = 90_000;

const OWNER_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const FLOW_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?flow\.google\.com(?:\/|$)|^https:\/\/labs\.google(?:\/|$)/i;

export type SessionWorkWindowAction = 'OPEN' | 'CLOSE' | 'STATUS' | 'MUTE';

export interface SessionWorkWindowTabInfo {
  tabId: number;
  url: string;
  title: string;
  active: boolean;
  muted?: boolean;
}

export interface SessionWorkWindowOutcome {
  ok: boolean;
  owner: string;
  action?: SessionWorkWindowAction;
  windowId?: number | null;
  tabId?: number | null;
  url?: string;
  createdWindow?: boolean;
  reusedTab?: boolean;
  open?: boolean;
  closed?: boolean;
  alreadyClosed?: boolean;
  remainingTabs?: number;
  mutedCount?: number;
  mutedTabIds?: number[];
  tabs?: SessionWorkWindowTabInfo[];
  windows?: Record<string, { open: boolean; windowId: number | null; tabs: SessionWorkWindowTabInfo[] }>;
  error?: string;
}

export interface SessionWorkWindowTaskPayload {
  id: string;
  action: SessionWorkWindowAction;
  owner: string;
  url?: string;
  urlPrefix?: string;
  active?: boolean;
  reuseUrl?: boolean;
  tabId?: number;
  createdAt: number;
}

interface PendingSessionWorkWindowTask extends SessionWorkWindowTaskPayload {
  claimed: boolean;
  resolve: (outcome: SessionWorkWindowOutcome) => void;
  timer: NodeJS.Timeout;
}

/** Normalizes a session owner name (`smm`, `video-auditor`, etc.); empty string means invalid. */
export function normalizeSessionWindowOwner(raw: unknown, fallback = SESSION_WORK_WINDOW_DEFAULT_OWNER): string {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return fallback;
  return OWNER_RE.test(s) ? s : '';
}

/** Validates a URL allowed inside a session background work window (blocks Google Flow and dangerous schemes). */
export function isAllowedSessionWindowUrl(raw: unknown): { ok: boolean; url?: string; error?: string } {
  const s = String(raw ?? '').trim();
  if (!s) return { ok: false, error: 'Falta la URL para abrir en la ventana de trabajo.' };
  if (s.length > 2048) return { ok: false, error: 'La URL es demasiado larga.' };
  if (/^about:blank$/i.test(s)) return { ok: true, url: 'about:blank' };
  if (FLOW_URL_RE.test(s)) {
    return { ok: false, error: 'Google Flow nunca se opera desde la extensión de Chrome.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, error: 'URL inválida.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'https:') {
    if (FLOW_URL_RE.test(parsed.href)) {
      return { ok: false, error: 'Google Flow nunca se opera desde la extensión de Chrome.' };
    }
    return { ok: true, url: parsed.href };
  }
  if (parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1')) {
    return { ok: true, url: parsed.href };
  }
  return {
    ok: false,
    error: 'Solo se permiten URLs https://, http://localhost, http://127.0.0.1 o about:blank.',
  };
}

export interface SessionWorkWindowQueueDeps {
  wakeExtension?: () => void;
  shouldRetryWake?: () => boolean;
  now?: () => number;
}

export function createSessionWorkWindowQueue(deps: SessionWorkWindowQueueDeps = {}) {
  const now = deps.now || Date.now;
  const pending = new Map<string, PendingSessionWorkWindowTask>();

  const enqueue = (spec: {
    action: SessionWorkWindowAction;
    owner: string;
    url?: string;
    urlPrefix?: string;
    active?: boolean;
    reuseUrl?: boolean;
    tabId?: number;
    timeoutMs?: number;
  }) => {
    const timeoutMs = Math.min(
      Math.max(Number(spec.timeoutMs) || SESSION_WORK_WINDOW_DEFAULT_TIMEOUT_MS, 2000),
      SESSION_WORK_WINDOW_MAX_TIMEOUT_MS
    );
    const id = `workwin_${now()}_${Math.random().toString(36).slice(2, 8)}`;
    let retryTimer: NodeJS.Timeout | null = null;

    const abort = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      const item = pending.get(id);
      if (item) {
        clearTimeout(item.timer);
        pending.delete(id);
      }
    };

    const promise = new Promise<SessionWorkWindowOutcome>((resolve) => {
      const timer = setTimeout(() => {
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        pending.delete(id);
        resolve({
          ok: false,
          owner: spec.owner,
          action: spec.action,
          error: `La extensión de Chrome no respondió en ${Math.round(timeoutMs / 1000)} s.`,
        });
      }, timeoutMs);
      timer.unref?.();

      pending.set(id, {
        id,
        action: spec.action,
        owner: spec.owner,
        ...(spec.url !== undefined ? { url: spec.url } : {}),
        ...(spec.urlPrefix !== undefined ? { urlPrefix: spec.urlPrefix } : {}),
        ...(spec.active !== undefined ? { active: Boolean(spec.active) } : {}),
        ...(spec.reuseUrl !== undefined ? { reuseUrl: Boolean(spec.reuseUrl) } : {}),
        ...(spec.tabId !== undefined ? { tabId: spec.tabId } : {}),
        createdAt: now(),
        claimed: false,
        resolve,
        timer,
      });

      try {
        deps.wakeExtension?.();
      } catch {}
      if (deps.wakeExtension) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          const current = pending.get(id);
          if (current && !current.claimed && (deps.shouldRetryWake ? deps.shouldRetryWake() : true)) {
            try {
              deps.wakeExtension?.();
            } catch {}
          }
        }, 2200);
        retryTimer.unref?.();
      }
    });

    return { id, promise, abort };
  };

  const unclaimedForExtension = (ts = now()): SessionWorkWindowTaskPayload[] => {
    const out: SessionWorkWindowTaskPayload[] = [];
    for (const [id, item] of pending.entries()) {
      if (ts - item.createdAt > SESSION_WORK_WINDOW_MAX_TIMEOUT_MS + 10_000) {
        clearTimeout(item.timer);
        pending.delete(id);
        continue;
      }
      if (!item.claimed) {
        out.push({
          id: item.id,
          action: item.action,
          owner: item.owner,
          ...(item.url !== undefined ? { url: item.url } : {}),
          ...(item.urlPrefix !== undefined ? { urlPrefix: item.urlPrefix } : {}),
          ...(item.active !== undefined ? { active: item.active } : {}),
          ...(item.reuseUrl !== undefined ? { reuseUrl: item.reuseUrl } : {}),
          ...(item.tabId !== undefined ? { tabId: item.tabId } : {}),
          createdAt: item.createdAt,
        });
      }
    }
    return out;
  };

  const claim = (
    id: string,
    caller: { hasAppWindow: boolean; hasWorkspace: boolean; allowWorkspaceFallback: boolean }
  ): { ok: boolean; status: number; error?: string } => {
    const item = pending.get(id);
    if (!item) return { ok: false, status: 200, error: 'not_found' };
    if (!caller.hasAppWindow && !(caller.allowWorkspaceFallback && caller.hasWorkspace)) {
      return { ok: false, status: 409, error: 'wrong_browser_profile' };
    }
    if (item.claimed) return { ok: false, status: 409, error: 'already_claimed' };
    item.claimed = true;
    return { ok: true, status: 200 };
  };

  const complete = (id: string, body: any): boolean => {
    const item = pending.get(id);
    if (!item) return false;
    clearTimeout(item.timer);
    pending.delete(id);
    const tabs: SessionWorkWindowTabInfo[] | undefined = Array.isArray(body?.tabs)
      ? body.tabs
          .filter((t: any) => t && typeof t.tabId === 'number')
          .map((t: any) => ({
            tabId: Number(t.tabId),
            url: String(t.url || ''),
            title: String(t.title || ''),
            active: Boolean(t.active),
            ...(t.muted !== undefined ? { muted: Boolean(t.muted) } : {}),
          }))
      : undefined;
    const mutedTabIds: number[] | undefined = Array.isArray(body?.mutedTabIds)
      ? body.mutedTabIds.map((x: any) => Number(x)).filter((n: number) => Number.isInteger(n) && n > 0)
      : undefined;
    item.resolve({
      ok: Boolean(body?.ok !== false),
      owner: String(body?.owner || item.owner),
      action: item.action,
      ...(body?.windowId !== undefined ? { windowId: typeof body.windowId === 'number' ? body.windowId : null } : {}),
      ...(body?.tabId !== undefined ? { tabId: typeof body.tabId === 'number' ? body.tabId : null } : {}),
      ...(body?.url !== undefined ? { url: String(body.url || '') } : {}),
      ...(body?.createdWindow !== undefined ? { createdWindow: Boolean(body.createdWindow) } : {}),
      ...(body?.reusedTab !== undefined ? { reusedTab: Boolean(body.reusedTab) } : {}),
      ...(body?.open !== undefined ? { open: Boolean(body.open) } : {}),
      ...(body?.closed !== undefined ? { closed: Boolean(body.closed) } : {}),
      ...(body?.alreadyClosed !== undefined ? { alreadyClosed: Boolean(body.alreadyClosed) } : {}),
      ...(typeof body?.remainingTabs === 'number' ? { remainingTabs: body.remainingTabs } : {}),
      ...(typeof body?.mutedCount === 'number' ? { mutedCount: body.mutedCount } : {}),
      ...(mutedTabIds ? { mutedTabIds } : {}),
      ...(tabs ? { tabs } : {}),
      ...(body?.windows && typeof body.windows === 'object' ? { windows: body.windows } : {}),
      ...(body?.error ? { error: String(body.error).slice(0, 300) } : {}),
    });
    return true;
  };

  const hasClaimedInFlight = (): boolean => {
    for (const item of pending.values()) {
      if (item.claimed) return true;
    }
    return false;
  };

  return {
    enqueue,
    unclaimedForExtension,
    claim,
    complete,
    hasClaimedInFlight,
    size: () => pending.size,
  };
}

export type SessionWorkWindowQueue = ReturnType<typeof createSessionWorkWindowQueue>;

export interface SessionWorkWindowRouteDeps {
  queue: SessionWorkWindowQueue;
  isLocal: (req: any) => boolean;
  /** Strictly direct local Mac socket (never tunnel); used with chrome-extension://<32 a-p> origin check for callbacks. */
  isDirectLocal?: (req: any) => boolean;
  allowWorkspaceFallback: () => boolean;
}

const CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;

/** Matches /api/extension/raise-window: direct local Mac socket AND empty Origin or chrome-extension://<32 a-p>. */
export function isExtensionCallbackRequest(req: any, isDirectLocal: boolean): boolean {
  if (!isDirectLocal) return false;
  const origin = String(req?.headers?.origin || '');
  return origin === '' || CHROME_EXTENSION_ORIGIN_RE.test(origin);
}

export function registerSessionWorkWindowRoutes(app: any, deps: SessionWorkWindowRouteDeps) {
  const localOnly = (req: any, res: any): boolean => {
    if (deps.isLocal(req)) return true;
    res.status(403).json({ ok: false, error: 'Solo desde la Mac.' });
    return false;
  };
  const extensionOnly = (req: any, res: any): boolean => {
    const direct = deps.isDirectLocal ? deps.isDirectLocal(req) : deps.isLocal(req);
    if (isExtensionCallbackRequest(req, direct)) return true;
    res.status(403).json({ ok: false, error: 'Solo la extensión de esta Mac.' });
    return false;
  };

  app.post('/api/extension/work-window/task-claim', (req: any, res: any) => {
    if (!extensionOnly(req, res)) return;
    const id = String(req.body?.id || '').trim();
    const out = deps.queue.claim(id, {
      hasAppWindow: Boolean(req.body?.hasAppWindow),
      hasWorkspace: Boolean(req.body?.hasWorkspace),
      allowWorkspaceFallback: deps.allowWorkspaceFallback(),
    });
    res.status(out.status).json(out.ok ? { ok: true, id } : { ok: false, error: out.error });
  });

  app.post('/api/extension/work-window/task-result', (req: any, res: any) => {
    if (!extensionOnly(req, res)) return;
    const id = String(req.body?.requestId || req.body?.id || '').trim();
    const matched = deps.queue.complete(id, req.body || {});
    res.json(matched ? { ok: true } : { ok: false, error: 'already_resolved_or_not_found' });
  });

  // Opens (or reuses) ONE dedicated normal background window for `owner` and creates a tab inside THAT SAME window.
  app.post('/api/extension/work-window/open', async (req: any, res: any) => {
    if (!localOnly(req, res)) return;
    const owner = normalizeSessionWindowOwner(req.body?.owner);
    if (!owner) {
      return res.status(400).json({ ok: false, error: 'owner inválido (usa letras, números, guiones o _).' });
    }
    const urlCheck = isAllowedSessionWindowUrl(req.body?.url);
    if (!urlCheck.ok || !urlCheck.url) {
      return res.status(400).json({ ok: false, error: urlCheck.error || 'URL inválida.' });
    }
    const task = deps.queue.enqueue({
      action: 'OPEN',
      owner,
      url: urlCheck.url,
      active: req.body?.active === true,
      reuseUrl: req.body?.reuseUrl === true,
      timeoutMs: req.body?.timeoutMs,
    });
    res.on?.('close', () => {
      if (!res.writableEnded) task.abort();
    });
    const outcome = await task.promise;
    res.status(outcome.ok ? 200 : 504).json(outcome);
  });

  // Closes the dedicated session window of `owner` (or a single tab inside it when `tabId` is given).
  app.post('/api/extension/work-window/close', async (req: any, res: any) => {
    if (!localOnly(req, res)) return;
    const owner = normalizeSessionWindowOwner(req.body?.owner);
    if (!owner) {
      return res.status(400).json({ ok: false, error: 'owner inválido (usa letras, números, guiones o _).' });
    }
    const rawTabId = req.body?.tabId;
    const tabId = rawTabId !== undefined && rawTabId !== null && rawTabId !== '' ? Number(rawTabId) : undefined;
    if (tabId !== undefined && (!Number.isInteger(tabId) || tabId <= 0)) {
      return res.status(400).json({ ok: false, error: 'tabId inválido.' });
    }
    const task = deps.queue.enqueue({
      action: 'CLOSE',
      owner,
      ...(tabId !== undefined ? { tabId } : {}),
      timeoutMs: req.body?.timeoutMs,
    });
    res.on?.('close', () => {
      if (!res.writableEnded) task.abort();
    });
    const outcome = await task.promise;
    res.status(outcome.ok ? 200 : 504).json(outcome);
  });

  // Mutes all tabs in `owner`'s dedicated session window (or a specific `tabId`, or background agent tabs matching `urlPrefix`).
  app.post('/api/extension/work-window/mute', async (req: any, res: any) => {
    if (!localOnly(req, res)) return;
    const owner = normalizeSessionWindowOwner(req.body?.owner);
    if (!owner) {
      return res.status(400).json({ ok: false, error: 'owner inválido (usa letras, números, guiones o _).' });
    }
    const rawTabId = req.body?.tabId;
    const tabId = rawTabId !== undefined && rawTabId !== null && rawTabId !== '' ? Number(rawTabId) : undefined;
    if (tabId !== undefined && (!Number.isInteger(tabId) || tabId <= 0)) {
      return res.status(400).json({ ok: false, error: 'tabId inválido.' });
    }
    let urlPrefix: string | undefined;
    if (req.body?.urlPrefix !== undefined && req.body?.urlPrefix !== null && String(req.body.urlPrefix).trim() !== '') {
      const check = isAllowedSessionWindowUrl(req.body.urlPrefix);
      if (!check.ok || !check.url || /^about:blank$/i.test(check.url)) {
        return res.status(400).json({ ok: false, error: check.error || 'urlPrefix inválido.' });
      }
      urlPrefix = check.url;
    }
    const task = deps.queue.enqueue({
      action: 'MUTE',
      owner,
      ...(tabId !== undefined ? { tabId } : {}),
      ...(urlPrefix ? { urlPrefix } : {}),
      timeoutMs: req.body?.timeoutMs,
    });
    res.on?.('close', () => {
      if (!res.writableEnded) task.abort();
    });
    const outcome = await task.promise;
    res.status(outcome.ok ? 200 : 504).json(outcome);
  });

  // Inspects the open status and tabs of `owner`'s dedicated background window (or `owner=all`).
  app.get('/api/extension/work-window/status', async (req: any, res: any) => {
    if (!localOnly(req, res)) return;
    const rawOwner = String(req.query?.owner ?? '').trim().toLowerCase();
    const owner = rawOwner === 'all' ? 'all' : normalizeSessionWindowOwner(rawOwner);
    if (!owner) {
      return res.status(400).json({ ok: false, error: 'owner inválido.' });
    }
    const task = deps.queue.enqueue({
      action: 'STATUS',
      owner,
      timeoutMs: req.query?.timeoutMs ? Number(req.query.timeoutMs) : undefined,
    });
    res.on?.('close', () => {
      if (!res.writableEnded) task.abort();
    });
    const outcome = await task.promise;
    res.status(outcome.ok ? 200 : 504).json(outcome);
  });
}
