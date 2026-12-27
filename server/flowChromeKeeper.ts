// The Chrome dedicated to Flow closes by itself when nobody uses it (12/24/2026, asked by the owner on 12/22: «deberían
// cerrarse solos si no se están usando y abrirse cuando se van a usar»). It takes from 0.5 to 1 GB of memory all day for
// a few hours of work. Opening it again needs nothing new: FlowCdpDriver.open() does it when an order needs it.
//
// It is looked at once a minute, from outside. It closes only after 8 minutes in a row in which every look found it
// unused (reduces Dock collision with Raydel's main Chrome), and any doubt counts as being used.
import type { FlowChromeSignals } from './flowCdpDriver';

export const FLOW_CHROME_QUIET_MS = 8 * 60 * 1000;
export const FLOW_CHROME_LOOK_MS = 60 * 1000;

/** A tab this server may close: Flow itself, or an empty one. Any other (a sign-in half done, somebody's page) stays. */
export function isFlowOrEmptyTab(url: string): boolean {
  const u = String(url || '').trim();
  if (!u || u === 'about:blank' || /^chrome:\/\/(newtab|new-tab-page)\/?$/i.test(u)) return true;
  return /^https:\/\/flow\.google\.com(\/|$)/i.test(u) || /^https:\/\/labs\.google\/fx\/([a-z-]+\/)?tools\/flow(\/|\?|#|$)/i.test(u);
}

/** Why it stays open, in Spanish for the log; '' when nobody is using it. */
export function whyFlowChromeStays(s: FlowChromeSignals, ownPid: number): string {
  if (s.tabs.some((u) => !isFlowOrEmptyTab(u))) return 'tiene abierta una pestaña que no es de Flow';
  // In front counts only while somebody is at the Mac: a production asked for from the iPhone may leave the window there
  // for hours with nobody looking. Two looks' worth, so no touch goes by between one look and the next.
  if (s.untouchedMs < 2 * FLOW_CHROME_LOOK_MS) {
    if (!s.frontPid) return 'no se sabe qué ventana está al frente';
    if (s.frontPid === s.pid) return 'su ventana está al frente';
  }
  if (s.clients.some((p) => p !== ownPid && p !== s.pid)) return 'otro programa está conectado a él';
  if (s.downloads > 0) return 'tiene una descarga a medias';
  return '';
}

export interface FlowChromeKeeperDeps {
  /** the switch, read on every look: turning it off needs no restart */
  enabled: () => boolean;
  /** what this server is doing that may need it (a production, a trailer, a review), or '' */
  busy: () => string;
  /** when this server last worked in it */
  lastUsedAt: () => number;
  look: () => Promise<FlowChromeSignals>;
  close: (stillQuiet: () => boolean) => Promise<{ closed: boolean; why?: string }>;
  log: (line: string) => void;
  now?: () => number;
  ownPid?: number;
}

export interface FlowChromeKeeper {
  /** one look, as the timer does */
  look: () => Promise<void>;
  start: () => void;
  stop: () => void;
}

export function createFlowChromeKeeper(deps: FlowChromeKeeperDeps): FlowChromeKeeper {
  const now = deps.now || Date.now;
  let quietSince = 0;
  let lastTabs = '';
  let stays = { why: '', since: 0, said: false };
  let lastLookAt = 0;
  let looking = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const look = async () => {
    if (looking) return;
    looking = true;
    try {
      const at = now();
      // the Mac was asleep, or too busy to look: those minutes were not seen, so they do not count
      if (lastLookAt && at - lastLookAt > 3 * FLOW_CHROME_LOOK_MS) quietSince = 0;
      lastLookAt = at;
      if (!deps.enabled() || deps.busy()) {
        quietSince = 0;
        return;
      }
      const seen = await deps.look();
      const why = seen.pid ? whyFlowChromeStays(seen, deps.ownPid ?? process.pid) : '';
      if (why !== stays.why) stays = { why, since: at, said: false };
      if (why && !stays.said && at - stays.since >= FLOW_CHROME_QUIET_MS) {
        stays.said = true; // once: a tab somebody forgot there would keep it open for days without a word
        deps.log(`El Chrome de Flow no se cierra: ${why}.`);
      }
      if (!seen.pid || why) {
        quietSince = 0;
        return;
      }
      // somebody goes from one page to another in it, by hand or with orders too short to be seen connected
      const tabs = [...seen.tabs].sort().join('\n');
      if (!quietSince || tabs !== lastTabs) quietSince = at;
      lastTabs = tabs;
      const from = Math.max(quietSince, deps.lastUsedAt());
      if (at - from < FLOW_CHROME_QUIET_MS) return;
      quietSince = 0;
      const done = await deps.close(() => deps.enabled() && !deps.busy() && deps.lastUsedAt() <= from);
      deps.log(
        done.closed
          ? `🌙 Chrome de Flow cerrado: ${Math.round((at - from) / 60000)} min sin usarse. Se abre solo cuando haga falta.`
          : `⚠️ El Chrome de Flow sigue abierto (${done.why || 'no se pudo cerrar'}). Se vuelve a mirar en 8 min.`
      );
    } catch {
      quietSince = 0; // it could not be looked at: as good as being used
    } finally {
      looking = false;
    }
  };

  return {
    look,
    start: () => {
      if (timer) return;
      timer = setInterval(look, FLOW_CHROME_LOOK_MS);
      timer.unref?.();
    },
    stop: () => {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
