import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  normalizeSessionWindowOwner,
  isAllowedSessionWindowUrl,
  isExtensionCallbackRequest,
  createSessionWorkWindowQueue,
  registerSessionWorkWindowRoutes,
} from '../server/sessionWorkWindow';
import { isOwnPageOrLocalTool } from '../server/ownPageOnly';

function loadExtensionManager(
  opts: {
    appUrls?: string[];
    geminiWorkWindowId?: number | null;
    beforeFocused?: boolean;
    getWorkBounds?: (ctx?: any) => any;
    rejectFocusedWithMinimized?: boolean;
    failMute?: boolean;
    failNavigate?: boolean;
    withNavigateTab?: boolean;
    onBeforeMuteTab?: (tabId: number, windows: Map<number, any>) => void | Promise<void>;
    onGetWindow?: (id: number, callIndex: number) => void;
  } = {}
) {
  const src = fs.readFileSync(path.join(process.cwd(), 'chrome-extension/session-work-window.js'), 'utf8');
  const ctx: Record<string, any> = {
    URL,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
    Date,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Math,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);

  let nextWinId = 100;
  let nextTabId = 1000;
  const storage = new Map<string, any>();
  const windows = new Map<number, any>();
  const createWindowCalls: any[] = [];
  const createTabCalls: any[] = [];
  const focusRestores: number[] = [];
  const removedTabs: number[] = [];
  const removedWindows: number[] = [];
  const mutedTabs: number[] = [];
  const navigatedTabs: Array<{ tabId: number; url: string }> = [];
  const logs: Array<{ ev: string; data: any }> = [];

  // Raydel's own browser window (must never be touched or focused away)
  windows.set(1, {
    id: 1,
    type: 'normal',
    incognito: false,
    focused: opts.beforeFocused !== undefined ? opts.beforeFocused : true,
    left: 0,
    top: 0,
    width: 1440,
    height: 900,
    tabs: [{ id: 10, windowId: 1, url: 'https://raydelw-a11y.github.io/Huellas-Master/', title: 'Huellas Master', active: true, pinned: false }],
  });

  let getWindowCalls = 0;
  const mgr = ctx.huellasCreateSessionWorkWindowManager({
    now: () => Date.now(),
    log: (ev: string, data: any) => logs.push({ ev, data }),
    loadStorage: async (k: string) => storage.get(k) ?? null,
    saveStorage: async (k: string, v: any) => {
      storage.set(k, JSON.parse(JSON.stringify(v)));
    },
    removeStorage: async (k: string) => {
      storage.delete(k);
    },
    getWindow: async (id: number) => {
      getWindowCalls += 1;
      if (opts.onGetWindow) opts.onGetWindow(id, getWindowCalls);
      const w = windows.get(id);
      if (!w) throw new Error('No window with id');
      return { ...w, tabs: w.tabs.map((t: any) => ({ ...t })) };
    },
    getLastFocusedWindow: async () => windows.get(1) || null,
    ...(opts.getWorkBounds ? { getWorkBounds: opts.getWorkBounds } : {}),
    createWindow: async (props: any) => {
      createWindowCalls.push(props);
      if (opts.rejectFocusedWithMinimized && props.state === 'minimized' && 'focused' in props) {
        throw new Error("The 'focused' property cannot be set when 'state' is 'minimized'");
      }
      // Small async yield to exercise concurrent Promise.all serialization
      await new Promise((r) => setTimeout(r, 15));
      const id = ++nextWinId;
      const tabId = ++nextTabId;
      const win = {
        id,
        type: props.type || 'normal',
        state: props.state || 'normal',
        incognito: false,
        focused: Boolean(props.focused),
        left: typeof props.left === 'number' ? props.left : 20,
        top: typeof props.top === 'number' ? props.top : 20,
        width: typeof props.width === 'number' ? props.width : 1200,
        height: typeof props.height === 'number' ? props.height : 800,
        tabs: [{ id: tabId, windowId: id, url: props.url, title: '', active: true, pinned: false }],
      };
      windows.set(id, win);
      return { ...win, tabs: win.tabs.map((t: any) => ({ ...t })) };
    },
    createTab: async (props: any) => {
      createTabCalls.push(props);
      const w = windows.get(props.windowId);
      if (!w) throw new Error('No window');
      const tab = {
        id: ++nextTabId,
        windowId: w.id,
        url: props.url,
        title: '',
        active: Boolean(props.active),
        pinned: false,
      };
      w.tabs.push(tab);
      return { ...tab };
    },
    muteTab: async (tabId: number) => {
      if (opts.onBeforeMuteTab) await opts.onBeforeMuteTab(tabId, windows);
      if (opts.failMute) return { id: tabId, mutedInfo: { muted: false } };
      mutedTabs.push(tabId);
      for (const w of windows.values()) {
        const t = w.tabs.find((x: any) => x.id === tabId);
        if (t) {
          t.mutedInfo = { muted: true };
          return { ...t };
        }
      }
      return null;
    },
    ...(opts.withNavigateTab
      ? {
          navigateTab: async (tabId: number, url: string) => {
            if (opts.failNavigate) throw new Error('Tab navigation failed');
            navigatedTabs.push({ tabId, url });
            for (const w of windows.values()) {
              const t = w.tabs.find((x: any) => x.id === tabId);
              if (t) {
                t.url = url;
                return { ...t };
              }
            }
            return null;
          },
        }
      : {}),
    removeTab: async (tabId: number) => {
      removedTabs.push(tabId);
      for (const [wid, w] of windows.entries()) {
        const idx = w.tabs.findIndex((t: any) => t.id === tabId);
        if (idx >= 0) {
          w.tabs.splice(idx, 1);
          if (w.tabs.length === 0) windows.delete(wid);
          return;
        }
      }
    },
    removeWindow: async (windowId: number) => {
      removedWindows.push(windowId);
      windows.delete(windowId);
    },
    restoreWindowFocus: async (windowId: number) => {
      focusRestores.push(windowId);
    },
    isAppTabUrl: (url: string) => {
      const u = String(url || '');
      if (opts.appUrls?.some((x) => u.startsWith(x))) return true;
      return /raydelw-a11y\.github\.io\/Huellas-Master/i.test(u);
    },
    geminiWorkWindowId: () => opts.geminiWorkWindowId ?? null,
  });

  return { ctx, mgr, windows, storage, createWindowCalls, createTabCalls, focusRestores, removedTabs, removedWindows, mutedTabs, navigatedTabs, logs };
}

test('sessionWorkWindow: validación de owner y URL (permite https/localhost y bloquea Flow y esquemas peligrosos)', () => {
  assert.equal(normalizeSessionWindowOwner(''), 'smm');
  assert.equal(normalizeSessionWindowOwner('SMM'), 'smm');
  assert.equal(normalizeSessionWindowOwner('video-auditor'), 'video-auditor');
  assert.equal(normalizeSessionWindowOwner('../bad owner'), '');

  assert.equal(isAllowedSessionWindowUrl('https://rumble.com/upload.php').ok, true);
  assert.equal(isAllowedSessionWindowUrl('https://www.facebook.com/').ok, true);
  assert.equal(isAllowedSessionWindowUrl('http://localhost:4200/').ok, true);
  assert.equal(isAllowedSessionWindowUrl('about:blank').ok, true);

  // Raydel (12/31 6:21 PM): Google Flow se permite abrir y silenciar en la ventana de trabajo (sin inyectar scripts ni debugger)
  assert.equal(isAllowedSessionWindowUrl('https://flow.google.com/').ok, true);
  assert.equal(isAllowedSessionWindowUrl('https://labs.google/fx/tools/flow').ok, true);
  // Esquemas peligrosos o HTTP remoto rechazados
  assert.equal(isAllowedSessionWindowUrl('javascript:alert(1)').ok, false);
  assert.equal(isAllowedSessionWindowUrl('file:///etc/passwd').ok, false);
  assert.equal(isAllowedSessionWindowUrl('chrome://extensions').ok, false);
  assert.equal(isAllowedSessionWindowUrl('http://example.com/').ok, false);
});

test('session-work-window.js: crea UNA sola ventana normal en segundo plano y abre todas las pestañas de SMM dentro de esa misma ventana', async () => {
  const env = loadExtensionManager();

  // 4 aperturas concurrentes (Rumble, Facebook, Instagram, TikTok): serializadas -> 1 sola ventana normal focused:false
  const results = await Promise.all([
    env.mgr.openTab({ owner: 'smm', url: 'https://rumble.com/upload.php' }),
    env.mgr.openTab({ owner: 'smm', url: 'https://business.facebook.com/' }),
    env.mgr.openTab({ owner: 'smm', url: 'https://www.instagram.com/' }),
    env.mgr.openTab({ owner: 'smm', url: 'https://www.tiktok.com/tiktokstudio/upload' }),
  ]);

  assert.equal(env.createWindowCalls.length, 1, 'solo debe crear UNA ventana para todas las pestañas de SMM');
  assert.deepEqual({ ...env.createWindowCalls[0] }, {
    url: 'https://rumble.com/upload.php',
    type: 'normal',
    focused: false,
  });
  assert.equal(env.createTabCalls.length, 3, 'las otras 3 pestañas deben abrirse en esa misma ventana');
  const winId = results[0].windowId;
  assert.equal(results[0].createdWindow, true);
  for (const r of results.slice(1)) {
    assert.equal(r.ok, true);
    assert.equal(r.createdWindow, false);
    assert.equal(r.windowId, winId);
  }
  for (const c of env.createTabCalls) {
    assert.equal(c.windowId, winId);
    assert.equal(c.active, false);
  }
  assert.equal(env.mgr.isSessionWindowId(winId), true);
  // Restaura foco a la ventana de Raydel si el nuevo recuadro solapaba
  assert.deepEqual(env.focusRestores, [1]);

  // reuseUrl: true reutiliza la pestaña existente dentro de la misma ventana
  const reused = await env.mgr.openTab({ owner: 'smm', url: 'https://www.instagram.com/', reuseUrl: true });
  assert.equal(reused.ok, true);
  assert.equal(reused.reusedTab, true);
  assert.equal(reused.windowId, winId);
  assert.equal(env.createTabCalls.length, 3);

  // status devuelve la ventana abierta con sus 4 pestañas
  const st = await env.mgr.statusOf({ owner: 'smm' });
  assert.equal(st.open, true);
  assert.equal(st.windowId, winId);
  assert.equal(st.tabs.length, 4);

  // Nunca cierra una pestaña ajena (de la ventana de Raydel)
  const foreignClose = await env.mgr.closeWindowOrTab({ owner: 'smm', tabId: 10 });
  assert.equal(foreignClose.ok, false);
  assert.equal(env.removedTabs.length, 0);

  // Cerrar 1 pestaña suya solo cierra esa pestaña
  const closeOne = await env.mgr.closeWindowOrTab({ owner: 'smm', tabId: results[1].tabId });
  assert.equal(closeOne.ok, true);
  assert.equal(closeOne.remainingTabs, 3);

  // Cerrar la sesión completa cierra esa única ventana y limpia el registro
  const closeAll = await env.mgr.closeWindowOrTab({ owner: 'smm' });
  assert.equal(closeAll.ok, true);
  assert.equal(closeAll.closed, true);
  assert.deepEqual(env.removedWindows, [winId]);
  assert.equal(env.mgr.isSessionWindowId(winId), false);
  // La ventana de Raydel (id 1) sigue intacta
  assert.equal(env.windows.has(1), true);

  // Cerrar de nuevo responde limpio (alreadyClosed)
  const again = await env.mgr.closeWindowOrTab({ owner: 'smm' });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyClosed, true);
});

test('session-work-window.js: dueños separados no se mezclan, rechaza Flow y protege ventanas si el usuario metió Huellas Master', async () => {
  const env = loadExtensionManager();

  const smm = await env.mgr.openTab({ owner: 'smm', url: 'https://rumble.com/' });
  const aud = await env.mgr.openTab({ owner: 'video-auditor', url: 'http://localhost:4200/' });
  assert.notEqual(smm.windowId, aud.windowId);

  // Google Flow se abre en silencio dentro de la ventana de trabajo (sin tocar la ventana de Raydel ni inyectar scripts)
  const flowRes = await env.mgr.openTab({ owner: 'smm', url: 'https://flow.google.com/project/abc' });
  assert.equal(flowRes.ok, true);
  assert.equal(flowRes.windowId, smm.windowId);
  assert.equal(
    env.windows.get(flowRes.windowId)?.tabs.find((t: any) => t.id === flowRes.tabId)?.mutedInfo?.muted,
    true,
    'Flow en ventana existente debe quedar silenciado'
  );

  // También en una ventana de trabajo recién creada para otro dueño (p. ej. editor-video)
  const flowNewWin = await env.mgr.openTab({ owner: 'editor-video', url: 'https://flow.google.com/project/xyz' });
  assert.equal(flowNewWin.ok, true);
  assert.equal(flowNewWin.createdWindow, true);
  assert.equal(
    env.windows.get(flowNewWin.windowId)?.tabs.find((t: any) => t.id === flowNewWin.tabId)?.mutedInfo?.muted,
    true,
    'Flow en ventana nueva debe nacer y quedar silenciado'
  );
  await env.mgr.closeWindowOrTab({ owner: 'editor-video' });

  // Cerrar video-auditor no toca la ventana de smm
  await env.mgr.closeWindowOrTab({ owner: 'video-auditor' });
  assert.equal(env.windows.has(smm.windowId), true);
  assert.equal(env.windows.has(aud.windowId), false);

  // Si el usuario arrastra Huellas Master dentro de la ventana de smm, nunca se cierra ni se reutiliza esa ventana
  env.windows.get(smm.windowId).tabs.push({
    id: 9999,
    windowId: smm.windowId,
    url: 'https://raydelw-a11y.github.io/Huellas-Master/',
    title: 'Huellas Master',
    active: false,
    pinned: false,
  });
  const nextSmm = await env.mgr.openTab({ owner: 'smm', url: 'https://www.tiktok.com/' });
  assert.equal(nextSmm.ok, true);
  assert.equal(nextSmm.createdWindow, true);
  assert.notEqual(nextSmm.windowId, smm.windowId);
});

test('sessionWorkWindow rutas HTTP: exige solo Mac local (403 fuera), despacha open/close/status y resuelve al recibir ack', async () => {
  let wakes = 0;
  const queue = createSessionWorkWindowQueue({ wakeExtension: () => void (wakes += 1) });
  const handlers: Record<string, (req: any, res: any) => any> = {};
  const fakeApp = {
    get: (p: string, fn: any) => (handlers[`GET ${p}`] = fn),
    post: (p: string, fn: any) => (handlers[`POST ${p}`] = fn),
  };
  let isLocalFlag = true;
  registerSessionWorkWindowRoutes(fakeApp, {
    queue,
    isLocal: (req) => isOwnPageOrLocalTool(req, isLocalFlag),
    isDirectLocal: () => isLocalFlag,
    allowWorkspaceFallback: () => false,
  });

  const call = (key: string, req: any) =>
    new Promise<{ status: number; body: any }>((resolve) => {
      let status = 200;
      const reqWithHeaders = { headers: { host: 'localhost:4200' }, ...req };
      const res: any = {
        writableEnded: false,
        status(code: number) {
          status = code;
          return this;
        },
        json(body: any) {
          this.writableEnded = true;
          resolve({ status, body });
        },
        on() {},
      };
      void handlers[key](reqWithHeaders, res);
    });

  // Validación estricta de task-claim / task-result (patrón /api/extension/raise-window):
  // - Permite chrome-extension://<32 chars a-p> local y Origin vacío local
  // - Rechaza cualquier página web, la página publicada y cualquier petición externa por túnel
  const VALID_EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  assert.equal(isExtensionCallbackRequest({ headers: { origin: VALID_EXT_ORIGIN } }, true), true);
  assert.equal(isExtensionCallbackRequest({ headers: {} }, true), true);
  assert.equal(isExtensionCallbackRequest({ headers: { origin: 'https://evil.example' } }, true), false);
  assert.equal(isExtensionCallbackRequest({ headers: { origin: 'https://raydelw-a11y.github.io' } }, true), false);
  assert.equal(isExtensionCallbackRequest({ headers: { origin: 'chrome-extension://invalid-id-123' } }, true), false);
  assert.equal(isExtensionCallbackRequest({ headers: { origin: VALID_EXT_ORIGIN } }, false), false);
  assert.equal(isExtensionCallbackRequest({ headers: {} }, false), false);

  // Remoto/túnel bloqueado con 403 en open, task-claim y task-result
  isLocalFlag = false;
  const denied = await call('POST /api/extension/work-window/open', { body: { owner: 'smm', url: 'https://rumble.com/' } });
  assert.equal(denied.status, 403);
  assert.equal(
    (await call('POST /api/extension/work-window/task-claim', { headers: { host: 'localhost:4200', origin: VALID_EXT_ORIGIN }, body: { id: 'x' } })).status,
    403
  );
  assert.equal(
    (await call('POST /api/extension/work-window/task-result', { headers: { host: 'localhost:4200', origin: VALID_EXT_ORIGIN }, body: { requestId: 'x', ok: true } })).status,
    403
  );
  isLocalFlag = true;

  // Páginas web (cualquier sitio o la página publicada) rechazadas con 403 en task-claim y task-result
  for (const badOrigin of ['https://evil.example', 'https://raydelw-a11y.github.io', 'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz']) {
    assert.equal(
      (await call('POST /api/extension/work-window/task-claim', { headers: { host: 'localhost:4200', origin: badOrigin }, body: { id: 'x' } })).status,
      403,
      `task-claim debe rechazar ${badOrigin}`
    );
    assert.equal(
      (await call('POST /api/extension/work-window/task-result', { headers: { host: 'localhost:4200', origin: badOrigin }, body: { requestId: 'x', ok: true } })).status,
      403,
      `task-result debe rechazar ${badOrigin}`
    );
  }
  // open/close/status siguen bloqueando orígenes chrome-extension:// o páginas ajenas vía isOwnPageOrLocalTool
  assert.equal(
    (await call('POST /api/extension/work-window/open', { headers: { host: 'localhost:4200', origin: VALID_EXT_ORIGIN }, body: { owner: 'smm', url: 'https://rumble.com/' } })).status,
    403
  );

  // Esquema peligroso rechazado con 400
  const badScheme = await call('POST /api/extension/work-window/open', { body: { owner: 'smm', url: 'javascript:alert(1)' } });
  assert.equal(badScheme.status, 400);

  // Flujo completo open -> unclaimed -> claim (con Origin chrome-extension://<32 a-p>) -> result (con Origin chrome-extension://<32 a-p>)
  const openPromise = call('POST /api/extension/work-window/open', {
    body: { owner: 'smm', url: 'https://rumble.com/upload.php', timeoutMs: 3000 },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(wakes >= 1);
  const pending = queue.unclaimedForExtension();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].action, 'OPEN');
  assert.equal(pending[0].owner, 'smm');

  const claimRes = await call('POST /api/extension/work-window/task-claim', {
    headers: { host: 'localhost:4200', origin: VALID_EXT_ORIGIN },
    body: { id: pending[0].id, hasAppWindow: true, hasWorkspace: true },
  });
  assert.equal(claimRes.status, 200);
  assert.equal(queue.hasClaimedInFlight(), true);

  // Segundo claim del mismo id devuelve 409
  const dupClaim = await call('POST /api/extension/work-window/task-claim', {
    headers: { host: 'localhost:4200', origin: VALID_EXT_ORIGIN },
    body: { id: pending[0].id, hasAppWindow: true, hasWorkspace: true },
  });
  assert.equal(dupClaim.status, 409);

  const resultAck = await call('POST /api/extension/work-window/task-result', {
    headers: { host: 'localhost:4200', origin: VALID_EXT_ORIGIN },
    body: {
      requestId: pending[0].id,
      ok: true,
      owner: 'smm',
      windowId: 77,
      tabId: 770,
      url: 'https://rumble.com/upload.php',
      createdWindow: true,
      tabs: [{ tabId: 770, url: 'https://rumble.com/upload.php', title: 'Rumble', active: true }],
    },
  });
  assert.equal(resultAck.status, 200);

  const openRes = await openPromise;
  assert.equal(openRes.status, 200);
  assert.equal(openRes.body.ok, true);
  assert.equal(openRes.body.windowId, 77);
  assert.equal(openRes.body.tabId, 770);
  assert.equal(openRes.body.createdWindow, true);
  assert.equal(queue.hasClaimedInFlight(), false);
});

test('huellasComputeSessionWorkBounds: elige mitad izquierda de S2-L, pantalla sin Huellas o ventana normal a un lado en 1 pantalla', () => {
  const { ctx } = loadExtensionManager();

  // 1. Setup de 3 pantallas de Raydel: S2-L (-1920), S2-R (0, principal con Antigravity/Chrome), interna (1920)
  const threeScreens = [
    { name: 'S2-L', isInternal: false, isPrimary: false, workArea: { left: -1920, top: 25, width: 1920, height: 1055 } },
    { name: 'S2-R', isInternal: false, isPrimary: true, workArea: { left: 0, top: 25, width: 1920, height: 1055 } },
    { name: 'Built-in', isInternal: true, isPrimary: false, workArea: { left: 1920, top: 25, width: 1512, height: 940 } },
  ];
  const s2lLeft = ctx.huellasComputeSessionWorkBounds(threeScreens, { left: 40, top: 40, width: 1440, height: 900 });
  assert.deepEqual({ ...s2lLeft }, {
    left: -1920,
    top: 25,
    width: 960,
    height: 1055,
    place: 's2l-left-half',
  });

  // 2. Dos pantallas sin S2-L: elige la pantalla donde NO está Huellas Master
  const twoScreens = [
    { name: 'Built-in', isInternal: true, isPrimary: true, workArea: { left: 0, top: 25, width: 1512, height: 940 } },
    { name: 'External-2', isInternal: false, isPrimary: false, workArea: { left: 1512, top: 25, width: 1920, height: 1055 } },
  ];
  const other = ctx.huellasComputeSessionWorkBounds(twoScreens, { left: 50, top: 50, width: 1200, height: 800 });
  assert.deepEqual({ ...other }, {
    left: 1512,
    top: 25,
    width: 960,
    height: 1055,
    place: 'other-screen',
  });

  // 2b. Dos pantallas sin S2-L y sin appRect: evita la pantalla primaria
  const otherNoApp = ctx.huellasComputeSessionWorkBounds(twoScreens, null);
  assert.equal(otherNoApp.place, 'other-screen');
  assert.equal(otherNoApp.left, 1512);

  // 3. Equipo de 1 sola pantalla: ventana normal a un lado (no minimizada, para no congelar Suno/Flow Music)
  const oneScreen = [{ name: 'Built-in', isInternal: true, isPrimary: true, workArea: { left: 0, top: 25, width: 1512, height: 940 } }];
  const singleRight = ctx.huellasComputeSessionWorkBounds(oneScreen, { left: 20, top: 20, width: 1400, height: 850 });
  assert.deepEqual({ ...singleRight }, {
    left: 752,
    top: 25,
    width: 760,
    height: 940,
    place: 'single-screen-side',
  });
  const singleLeft = ctx.huellasComputeSessionWorkBounds(oneScreen, { left: 720, top: 20, width: 780, height: 850 });
  assert.deepEqual({ ...singleLeft }, {
    left: 0,
    top: 25,
    width: 760,
    height: 940,
    place: 'single-screen-side',
  });

  // 4. Sin lista de pantallas: ventana normal sin foco (nunca minimizada)
  const none = ctx.huellasComputeSessionWorkBounds([], null);
  assert.deepEqual({ ...none }, { place: 'single-screen-side' });
});

test('session-work-window.js escenarios reales: (a) Antigravity al frente (10:06 AM) y (b) Chrome al frente (09:45 AM), multipantalla y 1 pantalla', async () => {
  const s2lBounds = { left: -1920, top: 25, width: 960, height: 1055, place: 's2l-left-half' };

  // (a1) Antigravity al frente (before.focused === false) + multipantalla S2-L izquierda:
  //      nace en S2-L izquierda, focused: false, y jamás llama restoreWindowFocus (no roba foco a Antigravity).
  const antigravityMulti = loadExtensionManager({
    beforeFocused: false,
    getWorkBounds: () => s2lBounds,
  });
  const rA1 = await antigravityMulti.mgr.openTab({ owner: 'smm', url: 'https://rumble.com/upload.php' });
  assert.equal(rA1.ok, true);
  assert.deepEqual({ ...antigravityMulti.createWindowCalls[0] }, {
    url: 'https://rumble.com/upload.php',
    type: 'normal',
    focused: false,
    left: -1920,
    top: 25,
    width: 960,
    height: 1055,
  });
  assert.deepEqual(antigravityMulti.focusRestores, [], 'con Antigravity al frente nunca debe restaurar foco a Chrome');

  // (a2) Antigravity al frente (before.focused === false) + 1 sola pantalla (ventana normal a un lado, sin foco y sin minimizar):
  const singleSideBounds = { left: 752, top: 25, width: 760, height: 940, place: 'single-screen-side' };
  const antigravitySingle = loadExtensionManager({
    beforeFocused: false,
    getWorkBounds: () => singleSideBounds,
  });
  const rA2 = await antigravitySingle.mgr.openTab({ owner: 'smm', url: 'https://business.facebook.com/' });
  assert.equal(rA2.ok, true);
  assert.equal(antigravitySingle.createWindowCalls.length, 1);
  assert.deepEqual({ ...antigravitySingle.createWindowCalls[0] }, {
    url: 'https://business.facebook.com/',
    type: 'normal',
    focused: false,
    left: 752,
    top: 25,
    width: 760,
    height: 940,
  });
  assert.deepEqual(antigravitySingle.focusRestores, [], 'en 1 pantalla a un lado con Antigravity al frente nunca roba foco');

  // (a2b) Si Chrome pide explícitamente state: 'minimized' y rechaza focused+minimized, sigue reintentando sin focused:
  const explicitMin = loadExtensionManager({
    beforeFocused: false,
    getWorkBounds: () => ({ state: 'minimized', place: 'explicit-minimized' }),
    rejectFocusedWithMinimized: true,
  });
  const rA2b = await explicitMin.mgr.openTab({ owner: 'smm', url: 'https://business.facebook.com/' });
  assert.equal(rA2b.ok, true);
  assert.equal(explicitMin.createWindowCalls.length, 2);
  assert.deepEqual({ ...explicitMin.createWindowCalls[1] }, {
    url: 'https://business.facebook.com/',
    type: 'normal',
    state: 'minimized',
  });

  // (a3) Antigravity al frente (before.focused === false) + solapamiento sin minimizar: tampoco roba foco a Antigravity
  const antigravityOverlap = loadExtensionManager({
    beforeFocused: false,
  });
  await antigravityOverlap.mgr.openTab({ owner: 'smm', url: 'https://www.instagram.com/' });
  assert.deepEqual(antigravityOverlap.focusRestores, [], 'nunca debe levantar Chrome sobre Antigravity cuando before.focused es false');

  // (b1) Chrome al frente (before.focused === true, caso 09:45 AM) + multipantalla S2-L izquierda:
  //      nace en S2-L izquierda sin solapar la ventana de Raydel (left: 0), sin necesidad de mover foco.
  const chromeMulti = loadExtensionManager({
    beforeFocused: true,
    getWorkBounds: () => s2lBounds,
  });
  const rB1 = await chromeMulti.mgr.openTab({ owner: 'smm', url: 'https://www.tiktok.com/tiktokstudio/upload' });
  assert.equal(rB1.ok, true);
  assert.equal(chromeMulti.createWindowCalls[0].left, -1920);
  assert.equal(chromeMulti.createWindowCalls[0].focused, false);
  assert.deepEqual(chromeMulti.focusRestores, [], 'en S2-L izquierda no solapa con la ventana principal de Raydel');

  // (b2) Chrome al frente (before.focused === true) + 1 sola pantalla (ventana normal a un lado, sin foco): reutiliza misma ventana y cierra limpia
  const chromeSingle = loadExtensionManager({
    beforeFocused: true,
    getWorkBounds: () => singleSideBounds,
  });
  const rB2a = await chromeSingle.mgr.openTab({ owner: 'smm', url: 'https://rumble.com/' });
  const rB2b = await chromeSingle.mgr.openTab({ owner: 'smm', url: 'https://www.instagram.com/' });
  assert.equal(rB2a.ok, true);
  assert.equal(rB2b.ok, true);
  assert.equal(rB2a.windowId, rB2b.windowId, 'las pestañas siguientes reutilizan la misma ventana aparte');
  assert.equal(chromeSingle.windows.get(rB2a.windowId).state, 'normal');
  const closedB2 = await chromeSingle.mgr.closeWindowOrTab({ owner: 'smm' });
  assert.equal(closedB2.closed, true);
});

test('work-tabs.js bloquea focused: true y drawAttention: true en ventanas de sesión (huellasIsSessionWorkWindowId) y manifest es >= 2.9.122', async () => {
  const workTabsSrc = fs.readFileSync(path.join(process.cwd(), 'chrome-extension/work-tabs.js'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'chrome-extension/manifest.json'), 'utf8'));
  const vmMatch = /^2\.9\.(\d+)$/.exec(String(manifest.version || ''));
  assert.ok(vmMatch && Number(vmMatch[1]) >= 122, `manifest.version esperada >= 2.9.122, actual: ${manifest.version}`);

  // Extraer el bloque real de chrome.windows.update de work-tabs.js y probarlo en VM con huellasIsSessionWorkWindowId
  const startMarker = 'const huellasPrevWindowsUpdate = chrome.windows.update.bind(chrome.windows);';
  const endMarker = '// Kept each sweep:';
  const startIdx = workTabsSrc.indexOf(startMarker);
  const endIdx = workTabsSrc.indexOf(endMarker, startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, 'bloque de chrome.windows.update encontrado en work-tabs.js');
  const snippet = workTabsSrc.slice(startIdx, endIdx);

  const rawUpdates: Array<{ id: number; props: any }> = [];
  const debugLogs: Array<{ ev: string; data: any }> = [];
  const ctx: Record<string, any> = {
    huellasWorkWindow: { id: 50 },
    huellasMacUnattended: false,
    huellasIsSessionWorkWindowId: (id: number) => id === 200,
    huellasDebugLog: (ev: string, data: any) => debugLogs.push({ ev, data }),
    chrome: {
      windows: {
        update: async (id: number, props: any) => {
          rawUpdates.push({ id, props: { ...props } });
          return { id, ...props };
        },
        get: async (id: number) => ({ id, state: 'normal', focused: false }),
      },
    },
    Object,
    Promise,
  };
  vm.createContext(ctx);
  vm.runInContext(snippet, ctx);

  // 1. Ventana de sesión (200) con usuario presente: bloquea focused: true y drawAttention: true por completo
  await ctx.chrome.windows.update(200, { focused: true, drawAttention: true });
  assert.equal(rawUpdates.length, 0, 'nunca debe enfocar ni llamar atención sobre ventana de sesión mientras Raydel usa la Mac');
  assert.equal(debugLogs.length, 1);

  // 2. Ventana de sesión (200) con propiedades mixtas: elimina focused/drawAttention y deja pasar width
  await ctx.chrome.windows.update(200, { focused: true, drawAttention: true, width: 960 });
  assert.equal(rawUpdates.length, 1);
  assert.deepEqual(rawUpdates[0], { id: 200, props: { width: 960 } });

  // 3. Ventana de trabajo Gemini (50) sigue igual de bloqueada
  await ctx.chrome.windows.update(50, { focused: true });
  assert.equal(rawUpdates.length, 1);

  // 4. Ventana de Raydel (1) pasa sin bloqueo
  await ctx.chrome.windows.update(1, { focused: true });
  assert.equal(rawUpdates.length, 2);
  assert.deepEqual(rawUpdates[1], { id: 1, props: { focused: true } });

  // 5. Con Mac desatendida (huellasMacUnattended = true), sí permite pasar
  ctx.huellasMacUnattended = true;
  await ctx.chrome.windows.update(200, { focused: true });
  assert.equal(rawUpdates.length, 3);
  assert.deepEqual(rawUpdates[2], { id: 200, props: { focused: true } });
});

test('session-work-window.js: auto-mutes via about:blank->mute->navigate, isolates owners on MUTE, and fails explicitly if mute fails', async () => {
  // 1. Two owners on the same domain (Skeptic #3) + about:blank -> mute -> navigate (Skeptic #4)
  const env = loadExtensionManager({ withNavigateTab: true });
  const smm1 = await env.mgr.openTab({ owner: 'smm', url: 'https://rumble.com/upload.php' });
  const aud1 = await env.mgr.openTab({ owner: 'video-auditor', url: 'https://rumble.com/v999' });
  assert.equal(smm1.ok, true);
  assert.equal(aud1.ok, true);
  assert.equal(env.createWindowCalls[0].url, 'about:blank', 'must create about:blank first to prevent initial sound burst');
  assert.deepEqual(env.navigatedTabs[0], { tabId: smm1.tabId, url: 'https://rumble.com/upload.php' });
  assert.equal(smm1.tabs.every((t: any) => t.muted === true), true);

  // Unmute BOTH owners' Rumble tabs; MUTE for 'smm' with urlPrefix MUST mute ONLY smm's tab, NEVER video-auditor's!
  env.windows.get(smm1.windowId).tabs[0].mutedInfo = { muted: false };
  env.windows.get(aud1.windowId).tabs[0].mutedInfo = { muted: false };
  const muteSmm = await env.mgr.runTask({ action: 'MUTE', owner: 'smm', urlPrefix: 'https://rumble.com' });
  assert.equal(muteSmm.ok, true);
  assert.deepEqual(muteSmm.mutedTabIds, [smm1.tabId]);
  assert.equal(env.windows.get(smm1.windowId).tabs[0].mutedInfo.muted, true);
  assert.equal(env.windows.get(aud1.windowId).tabs[0].mutedInfo.muted, false, 'MUTE for smm must NEVER affect video-auditor');

  // Owner with no open window -> ok: false (never scans other owners' windows)
  const muteNone = await env.mgr.runTask({ action: 'MUTE', owner: 'other-agent', urlPrefix: 'https://rumble.com' });
  assert.equal(muteNone.ok, false);

  // Rejects muting foreign tabId (Raydel's app tab 10)
  const foreignMute = await env.mgr.runTask({ action: 'MUTE', owner: 'smm', tabId: 10 });
  assert.equal(foreignMute.ok, false);
  assert.equal(env.mutedTabs.includes(10), false);

  // 2. Mute failure (Skeptic #4 & R3 #1): openTab returns ok: false, removes ONLY the blank tab (never personal tabs), and NEVER navigates!
  const envFail = loadExtensionManager({ withNavigateTab: true, failMute: true });
  const failOpen = await envFail.mgr.openTab({ owner: 'smm', url: 'https://www.tiktok.com/tiktokstudio/upload' });
  assert.equal(failOpen.ok, false);
  assert.equal(envFail.navigatedTabs.length, 0, 'must NEVER navigate to noisy URL when mute fails');
  assert.equal(envFail.removedTabs.length, 1, 'must remove only the unmuted blank tab on failure');
  assert.equal(envFail.removedWindows.length, 0, 'must NOT blindly call removeWindow');

  // 3. Skeptic R2 #1: reuseUrl skips pinned/grouped tabs and creates a fresh muted tab; explicit MUTE on pinned tabId returns ok: false
  env.windows.get(smm1.windowId).tabs[0].pinned = true;
  env.windows.get(smm1.windowId).tabs[0].mutedInfo = { muted: false };
  const reusePinned = await env.mgr.openTab({ owner: 'smm', url: 'https://rumble.com/upload.php', reuseUrl: true });
  assert.equal(reusePinned.ok, true);
  assert.equal(reusePinned.reusedTab, false, 'must NOT reuse pinned protected tab');
  assert.notEqual(reusePinned.tabId, smm1.tabId);
  const mutePinnedExplicit = await env.mgr.runTask({ action: 'MUTE', owner: 'smm', tabId: smm1.tabId });
  assert.equal(mutePinnedExplicit.ok, false, 'explicit MUTE on protected tabId must return ok: false');

  // 4. Skeptic R2 #3 & R3 #1: navigateTab failure returns ok: false and removes ONLY the blank tab (preserves any personal tab dragged in!)
  const envNavFail = loadExtensionManager({ withNavigateTab: true, failNavigate: true });
  const navFailOpen = await envNavFail.mgr.openTab({ owner: 'smm', url: 'https://rumble.com/upload.php' });
  assert.equal(navFailOpen.ok, false);
  assert.equal(envNavFail.removedTabs.length, 1, 'must remove only the empty about:blank tab when navigation fails');
  assert.equal(envNavFail.removedWindows.length, 0, 'must NOT blindly remove the entire window on navigation failure');

  // 5. Skeptic R4 #1: 2 tabs in session window; Raydel drags tab 2 to his personal window (1) WHILE tab 1 is being muted -> tab 2 MUST remain untouched!
  let movedDuringMute = false;
  let draggedTabId = 0;
  const envDrag = loadExtensionManager({
    withNavigateTab: true,
    onBeforeMuteTab: (tabId, wins) => {
      if (!movedDuringMute && draggedTabId && tabId !== draggedTabId) {
        for (const w of wins.values()) {
          const idx = w.tabs.findIndex((t: any) => t.id === draggedTabId);
          if (idx >= 0 && w.id !== 1) {
            const [moved] = w.tabs.splice(idx, 1);
            moved.windowId = 1;
            wins.get(1).tabs.push(moved);
            movedDuringMute = true;
            break;
          }
        }
      }
    },
  });
  const d1 = await envDrag.mgr.openTab({ owner: 'smm', url: 'https://rumble.com/upload.php' });
  const d2 = await envDrag.mgr.openTab({ owner: 'smm', url: 'https://www.instagram.com/' });
  const dragWin = envDrag.windows.get(d1.windowId);
  dragWin.tabs[0].mutedInfo = { muted: false };
  dragWin.tabs[1].mutedInfo = { muted: false };
  draggedTabId = d2.tabId;
  const dragMuteRes = await envDrag.mgr.runTask({ action: 'MUTE', owner: 'smm' });
  assert.equal(movedDuringMute, true);
  assert.equal(dragMuteRes.ok, true);
  assert.deepEqual(dragMuteRes.mutedTabIds, [d1.tabId], 'only tab 1 remaining in session window may be muted');
  const movedTabInRaydelWin = envDrag.windows.get(1).tabs.find((t: any) => t.id === d2.tabId);
  assert.ok(movedTabInRaydelWin, 'dragged tab 2 must exist in Raydel window 1');
  assert.equal(movedTabInRaydelWin.mutedInfo.muted, false, 'dragged tab 2 in Raydel window must NEVER be muted');

  // 6. Skeptic R5 #1: initial getWindow succeeds during MUTE, next getWindow throws -> returns ok: false & preserves tabs!
  let failNextGetWindow = false;
  let muteGetCount = 0;
  const envQueryErr = loadExtensionManager({
    withNavigateTab: true,
    onGetWindow: () => {
      if (failNextGetWindow) {
        muteGetCount += 1;
        if (muteGetCount >= 2) throw new Error('chrome.windows.get transient error');
      }
    },
  });
  const q1 = await envQueryErr.mgr.openTab({ owner: 'smm', url: 'https://rumble.com/upload.php' });
  envQueryErr.windows.get(q1.windowId).tabs[0].mutedInfo = { muted: false };
  failNextGetWindow = true;
  const queryErrMute = await envQueryErr.mgr.runTask({ action: 'MUTE', owner: 'smm' });
  assert.equal(queryErrMute.ok, false, 'MUTE must return ok: false when fresh getWindow fails');
  assert.equal(envQueryErr.windows.get(q1.windowId).tabs.length, 1, 'tabs must remain intact on query error');
});
