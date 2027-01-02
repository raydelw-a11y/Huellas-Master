// Google Flow CDP driver (without Chrome extension): talks directly to the user's open Chrome over Chrome's
// official DevTools Protocol (CDP), keeping chrome-extension/ completely off flow.google.com.
//
// Supported official CDP connection mechanisms:
// 1. Explicit URL via env HUELLAS_CHROME_CDP_URL or data/config.json → flowAutoCdpUrl (e.g. http://127.0.0.1:9222)
// 2. Chrome's official remote-debugging DevToolsActivePort file written when the user enables
//    chrome://inspect/#remote-debugging (or starts Chrome with --remote-debugging-port)
//
// Safety invariant: NEVER solves, clicks through, waits out, or bypasses any CAPTCHA, anti-bot gate, or login screen.
// Whenever a sign-in or verification screen is detected (read-only DOM check), it halts immediately with
// needsUserAction: true so the user handles it manually in Chrome.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile, execFileSync, spawn } from 'child_process';
import { sheetsLabel, sheetsRule, type PictureSheet } from '../src/utils/characterSheets';

export const FLOW_DEDICATED_CDP_PORT = Math.max(
  1024,
  Math.min(65535, Number(process.env.HUELLAS_FLOW_CDP_PORT) || 9223)
);

export function getFlowDedicatedProfileDir(): string {
  const envDir = String(process.env.HUELLAS_FLOW_PROFILE_DIR || '').trim();
  if (envDir) return envDir;
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster', 'flow-chrome-profile');
  }
  return path.join(os.homedir(), '.huellas-master', 'flow-chrome-profile');
}

export function isFlowDedicatedProfileInitialized(): boolean {
  const dir = getFlowDedicatedProfileDir();
  return fs.existsSync(path.join(dir, 'Local State')) || fs.existsSync(path.join(dir, 'Default'));
}

function findChromeExecutable(): string {
  const envBin = String(process.env.HUELLAS_CHROME_BIN || '').trim();
  if (envBin && fs.existsSync(envBin)) return envBin;
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find((p) => fs.existsSync(p)) || '';
}

// ---- the dedicated Chrome is opened when it is needed and closed when nobody uses it (12/24/2026) ----

type FlowChromeLaunch = { ok: boolean; alreadyRunning?: boolean; httpBase: string; profileDir: string; error?: string };

/** On a loaded Mac Chrome can take a minute to answer: whoever asked waits instead of failing. */
const FLOW_CHROME_START_MS = 90_000;

let flowChromeStarting: Promise<FlowChromeLaunch> | null = null;
let flowChromeClosing: Promise<{ closed: boolean; why?: string }> | null = null;
let flowChromeLastUse = 0;
let flowChromeOpenedAt = 0;
let activeFlowDriverOps = 0;

/** Marks the dedicated Flow Chrome as actively used right now (refreshes the 8-minute idle auto-close timer). */
export function touchFlowChromeActivity(): void {
  flowChromeLastUse = Date.now();
}

/** Count of active long-running Flow generation/wait/download operations in progress. */
export function flowChromeActiveOps(): number {
  return activeFlowDriverOps;
}

/** When the server last opened the dedicated Chrome or worked in it (0 = not since it started). */
export function flowChromeLastUsedAt(): number {
  return flowChromeLastUse;
}

export function flowChromeLog(line: string) {
  console.log(`[FlowChrome] ${new Date().toLocaleTimeString('en-GB', { hour12: false, timeZone: 'America/New_York' })} ${line}`);
}

/**
 * What a command prints, or '' when it fails or takes too long. In UTF-8: without it `ps` does not write «ñ» as it is.
 * With `orThrow`, one cut short is an error instead of «nothing there» (an exit code is not: `lsof` ends with 1 when it
 * finds nothing).
 */
function outputOf(bin: string, args: string[], opts: { orThrow?: boolean; timeoutMs?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, LC_ALL: 'en_US.UTF-8' };
    execFile(bin, args, { timeout: opts.timeoutMs || 8000, maxBuffer: 4 * 1024 * 1024, env }, (err, out) => {
      if (opts.orThrow && err && typeof (err as any).code !== 'number') reject(err);
      else resolve(String(out || ''));
    });
  });
}

/**
 * The process of the dedicated Flow Chrome, or 0. It has to listen on the port AND run on the dedicated profile: the
 * user's own Chrome is never taken for it.
 */
export async function dedicatedFlowChromePid(): Promise<number> {
  const listening = await outputOf('/usr/sbin/lsof', ['-nP', `-iTCP:${FLOW_DEDICATED_CDP_PORT}`, '-sTCP:LISTEN', '-Fp']);
  const pid = Number(listening.match(/^p(\d+)$/m)?.[1]) || 0;
  if (!pid) return 0;
  const command = await outputOf('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)]);
  const ours =
    command.includes(`--user-data-dir=${getFlowDedicatedProfileDir()}`) &&
    command.includes(`--remote-debugging-port=${FLOW_DEDICATED_CDP_PORT}`);
  return ours ? pid : 0;
}

/** Who is using the dedicated Chrome right now, looked at from outside: nothing is written to it. */
export interface FlowChromeSignals {
  /** its process, 0 when it is not open */
  pid: number;
  /** addresses of its tabs */
  tabs: string[];
  /** process of the app in front on this Mac (0 = not known) */
  frontPid: number;
  /** how long nobody has touched this Mac's keyboard or mouse (0 when it is not known) */
  untouchedMs: number;
  /** programs connected to its debugging port, this server among them */
  clients: number[];
  /** files it has half downloaded */
  downloads: number;
}

/** The process of the app in front, or 0. (`lsappinfo` stopped telling it in macOS 27: it answers with everything NULL.) */
async function frontAppPid(): Promise<number> {
  const out = await outputOf('/usr/bin/osascript', [
    '-l',
    'JavaScript',
    '-e',
    `ObjC.import('AppKit'); var a = $.NSWorkspace.sharedWorkspace.frontmostApplication; a.isNil() ? 0 : a.processIdentifier`,
  ]);
  return Number(out.trim()) || 0;
}

/** Throws when it could not be seen whether somebody uses it: whoever asks takes that as being used. */
export async function lookAtFlowChrome(): Promise<FlowChromeSignals> {
  const nobody: FlowChromeSignals = { pid: 0, tabs: [], frontPid: 0, untouchedMs: 0, clients: [], downloads: 0 };
  const pid = await dedicatedFlowChromePid();
  if (!pid) return nobody;
  const [list, frontPid, input, connected, files] = await Promise.all([
    fetch(`http://127.0.0.1:${FLOW_DEDICATED_CDP_PORT}/json/list`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json() as Promise<any[]>),
    frontAppPid(),
    outputOf('/usr/sbin/ioreg', ['-r', '-d', '1', '-k', 'HIDIdleTime', '-c', 'IOHIDSystem'], { orThrow: true }),
    outputOf('/usr/sbin/lsof', ['-nP', `-iTCP:${FLOW_DEDICATED_CDP_PORT}`, '-sTCP:ESTABLISHED', '-Fp'], { orThrow: true }),
    outputOf('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-Fn'], { orThrow: true }),
  ]);
  return {
    pid,
    tabs: (Array.isArray(list) ? list : []).filter((t) => t?.type === 'page').map((t) => String(t?.url || '')),
    frontPid,
    untouchedMs: Math.round((Number(input.match(/"HIDIdleTime"\s*=\s*(\d+)/)?.[1]) || 0) / 1e6), // nanoseconds
    clients: [...connected.matchAll(/^p(\d+)$/gm)].map((m) => Number(m[1])).filter((p) => p !== pid),
    downloads: (files.match(/\.crdownload$/gm) || []).length,
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Closes the dedicated Flow Chrome the normal way, as its own menu would: Chrome saves its profile, and with it the
 * signed-in session. Never by killing it. `stillQuiet` is asked again at the last moment; an order that arrives while
 * it closes waits for the end and opens it again (`open` and `launchDedicatedFlowChrome` look at `flowChromeClosing`).
 */
export async function closeDedicatedFlowChrome(stillQuiet: () => boolean): Promise<{ closed: boolean; why?: string }> {
  if (flowChromeClosing) return { closed: false, why: 'ya se estaba cerrando' };
  if (flowChromeStarting) return { closed: false, why: 'se está abriendo' };
  if (!stillQuiet()) return { closed: false, why: 'se acaba de usar' };
  const run = (async (): Promise<{ closed: boolean; why?: string }> => {
    const pid = await dedicatedFlowChromePid();
    if (!pid) return { closed: false, why: 'no se encontró su proceso' };
    const ver = await fetchJsonVersion(`http://127.0.0.1:${FLOW_DEDICATED_CDP_PORT}`, 3500);
    if (!ver?.webSocketDebuggerUrl) return { closed: false, why: 'no contesta' };
    const conn = await CdpConnection.connect(ver.webSocketDebuggerUrl, 10_000);
    try {
      if (!stillQuiet()) return { closed: false, why: 'se acaba de usar' };
      // the connection usually goes before the answer comes
      await conn.send('Browser.close', {}, undefined, 10_000).catch(() => {});
      // about a second; minutes on a very busy Mac, and an order that came meanwhile must not meet one on its way out
      for (let i = 0; i < 360 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 500));
      if (isAlive(pid)) return { closed: false, why: 'no se cerró en 3 min' };
      frontTurn++;
      sharedFlowCdp = null;
      return { closed: true };
    } finally {
      conn.close();
    }
  })().catch((e: any) => ({ closed: false, why: String(e?.message || e).slice(0, 160) }));
  flowChromeClosing = run;
  try {
    return await run;
  } finally {
    flowChromeClosing = null;
  }
}

export interface FlowChromeLaunchOptions {
  /** When true on macOS, hides ONLY Flow Chrome's process by PID as soon as CDP opens and restores the frontmost app. */
  keepBehind?: boolean;
}

export interface FlowChromeMacUiHooks {
  platform?: () => string;
  frontAppPid?: () => Promise<number>;
  hidePid?: (pid: number) => Promise<void>;
  showPid?: (pid: number) => Promise<void>;
  bringToFront?: (pid: number) => Promise<void>;
  isHiddenPid?: (pid: number) => Promise<boolean | null>;
  tickMs?: number;
}

let macUiHooksForTest: FlowChromeMacUiHooks | null = null;

/** Test-only hook to observe/mock macOS AppKit visibility/focus calls without touching real windows. */
export function __setFlowChromeMacUiHooksForTest(hooks: FlowChromeMacUiHooks | null): void {
  macUiHooksForTest = hooks;
}

function sanitizePid(pid: number): number {
  const safe = Math.trunc(Number(pid));
  return Number.isFinite(safe) && safe > 0 ? safe : 0;
}

/** JXA script that puts a process in front by PID, never by name: there are two «Google Chrome». */
export function buildBringToFrontJxa(pid: number): string {
  const safePid = sanitizePid(pid);
  if (!safePid) return '';
  return `ObjC.import('AppKit'); var a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${safePid}); if (!a.isNil()) a.activateWithOptions(3); ''`;
}

/**
 * JXA script that hides ONLY a process by PID via AppKit `performSelector` (live-verified on macOS:
 * direct `a.hide()` fails in JXA with `TypeError: a.hide is not a function`).
 */
export function buildHideAppByPidJxa(pid: number): string {
  const safePid = sanitizePid(pid);
  if (!safePid) return '';
  return `ObjC.import('AppKit'); ObjC.import('Foundation'); var a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${safePid}); if (!a.isNil()) a.performSelector($.NSSelectorFromString('hide')); ''`;
}

/** JXA script that unhides and activates a process by PID when the owner needs it (login, CAPTCHA, or manual launch button). */
export function buildShowAppByPidJxa(pid: number): string {
  const safePid = sanitizePid(pid);
  if (!safePid) return '';
  return `ObjC.import('AppKit'); ObjC.import('Foundation'); var a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${safePid}); if (!a.isNil()) { a.performSelector($.NSSelectorFromString('unhide')); a.activateWithOptions(3); } ''`;
}

/** JXA script that reports whether a process PID is currently hidden (`'1'` / `'0'`, or `''` if not a GUI app). */
export function buildIsAppHiddenByPidJxa(pid: number): string {
  const safePid = sanitizePid(pid);
  if (!safePid) return '';
  return `ObjC.import('AppKit'); var a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${safePid}); a.isNil() ? '' : (a.hidden ? '1' : '0')`;
}

function currentPlatform(): string {
  return macUiHooksForTest?.platform ? macUiHooksForTest.platform() : process.platform;
}

async function currentFrontAppPid(): Promise<number> {
  if (macUiHooksForTest?.frontAppPid) return macUiHooksForTest.frontAppPid();
  return frontAppPid();
}

/**
 * Launches Chrome with a dedicated user-data-dir and `--remote-debugging-port=9223`.
 * Because this uses Chrome's official dedicated debugging profile flag, Chrome NEVER pops up
 * the interactive "Allow remote debugging?" dialog — enabling 100% unattended runs from iPhone
 * once the user signs into Google Flow a single time in that profile.
 */
export function launchDedicatedFlowChrome(
  openUrl = 'https://flow.google.com/',
  opts: FlowChromeLaunchOptions = {}
): Promise<FlowChromeLaunch> {
  touchFlowChromeActivity();
  // two orders at once never open it twice
  if (!flowChromeStarting) {
    flowChromeStarting = startDedicatedFlowChrome(openUrl, opts).finally(() => {
      flowChromeStarting = null;
      touchFlowChromeActivity();
    });
  }
  return flowChromeStarting;
}

/** Puts an app in front by its process, never by its name: there are two «Google Chrome». */
async function bringToFront(pid: number): Promise<void> {
  const safePid = sanitizePid(pid);
  if (!safePid) return;
  if (macUiHooksForTest?.bringToFront) {
    await macUiHooksForTest.bringToFront(safePid);
    return;
  }
  await outputOf('/usr/bin/osascript', ['-l', 'JavaScript', '-e', buildBringToFrontJxa(safePid)]);
}

/** Hides ONLY Flow Chrome's process by PID so it stays off the user's screen (including multi-monitor setups). */
async function hideAppByPid(pid: number): Promise<void> {
  const safePid = sanitizePid(pid);
  if (!safePid) return;
  if (macUiHooksForTest?.hidePid) {
    await macUiHooksForTest.hidePid(safePid);
    return;
  }
  await outputOf('/usr/bin/osascript', ['-l', 'JavaScript', '-e', buildHideAppByPidJxa(safePid)]);
}

/** Unhides and brings Flow Chrome's process to front by PID when the owner needs it. */
async function showAppByPid(pid: number): Promise<void> {
  const safePid = sanitizePid(pid);
  if (!safePid) return;
  if (macUiHooksForTest?.showPid) {
    await macUiHooksForTest.showPid(safePid);
    return;
  }
  await outputOf('/usr/bin/osascript', ['-l', 'JavaScript', '-e', buildShowAppByPidJxa(safePid)]);
}

async function isAppHiddenByPid(pid: number): Promise<boolean | null> {
  const safePid = sanitizePid(pid);
  if (!safePid) return null;
  if (macUiHooksForTest?.isHiddenPid) {
    return macUiHooksForTest.isHiddenPid(safePid);
  }
  const out = (await outputOf('/usr/bin/osascript', ['-l', 'JavaScript', '-e', buildIsAppHiddenByPidJxa(safePid)])).trim();
  if (out === '1') return true;
  if (out === '0') return false;
  return null;
}

let frontTurn = 0;

/**
 * Chrome puts its window in front when it opens (and on multi-monitor Macs can stay visible on the main screen even
 * when another app regains focus). For an unattended launch (`keepBehind: true`), hides ONLY Flow's Chrome process by
 * PID and returns focus to the app that was in front, stopping immediately if `showDedicatedFlowChrome()` is called.
 */
async function giveFrontBack(before: number, opts: { hidePid?: number; turn?: number } = {}): Promise<void> {
  if (currentPlatform() !== 'darwin') return;
  const targetPid = sanitizePid(opts.hidePid || 0);
  if (!before && !targetPid) return;
  const turn = opts.turn ?? ++frontTurn;
  const tickMs = Math.max(10, macUiHooksForTest?.tickMs ?? 500);
  for (let i = 0, given = 0; i < 16 && given < 2; i++) {
    await new Promise<void>((r) => {
      const t = setTimeout(r, tickMs);
      t.unref?.();
    });
    if (turn !== frontTurn) return; // Flow needs the owner now: its window stays in front
    const flowPid = targetPid || (await dedicatedFlowChromePid());
    if (!flowPid || turn !== frontTurn || !isAlive(flowPid)) return;
    const now = await currentFrontAppPid();
    if (turn !== frontTurn) return;
    if (now === flowPid) {
      given++;
      await hideAppByPid(flowPid);
      if (before && before !== flowPid && turn === frontTurn) await bringToFront(before);
      continue;
    }
    // On multi-monitor Macs, Chrome can finish mapping its first NSWindow slightly after :9223 answers without
    // becoming frontmost: re-hide it during the first ~3 s if AppKit reports it visible.
    if (i < 6 && targetPid) {
      const hidden = await isAppHiddenByPid(flowPid);
      if (turn !== frontTurn) return;
      if (hidden === false) {
        await hideAppByPid(flowPid);
        if (before && before !== flowPid && (await currentFrontAppPid()) === flowPid && turn === frontTurn) {
          await bringToFront(before);
        }
      }
    }
  }
}

/** Flow asks for something only the owner can do (sign in, a CAPTCHA, or manual launch button): unhide and go in front. */
export async function showDedicatedFlowChrome(): Promise<void> {
  frontTurn++;
  if (currentPlatform() !== 'darwin') return;
  const pid = await dedicatedFlowChromePid();
  if (pid) await showAppByPid(pid);
}

const ARCH_BIN = '/usr/bin/arch';
const SYSCTL_BIN = '/usr/sbin/sysctl';
let cachedAppleSilicon: boolean | null = null;

/**
 * Detects Apple Silicon immune to Rosetta 2 (`process.arch` reports `'x64'` when Node runs under Rosetta 2).
 * Uses `/usr/sbin/sysctl -n hw.optional.arm64 === '1'` on macOS.
 */
export function isAppleSiliconMac(opts?: {
  platform?: string;
  readSysctl?: () => string;
}): boolean {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'darwin') return false;
  if (opts?.readSysctl) {
    try {
      return String(opts.readSysctl() || '').trim() === '1';
    } catch {
      return false;
    }
  }
  if (cachedAppleSilicon !== null) return cachedAppleSilicon;
  try {
    const out = execFileSync(SYSCTL_BIN, ['-n', 'hw.optional.arm64'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    cachedAppleSilicon = String(out || '').trim() === '1';
  } catch {
    cachedAppleSilicon = false;
  }
  return cachedAppleSilicon;
}

export interface FlowChromeSpawnSpec {
  command: string;
  args: string[];
  arm64Wrapped: boolean;
  appleSilicon: boolean;
}

/**
 * Builds the spawn command and flags for the dedicated Flow Chrome (port 9223).
 * - On Apple Silicon: wraps Chrome with `/usr/bin/arch -arm64` so it runs native arm64 instead of inheriting
 *   Rosetta 2 (`x86_64`) from `:4200`'s Node process, and omits Intel-only `--disable-accelerated-video-*` flags.
 * - On Intel Macs (and non-darwin): spawns Chrome directly and keeps the Intel video-decode/encode disable flags.
 */
export interface FlowScreenInfo {
  isMain?: boolean;
  x: number;
  yTop: number;
  w: number;
  h: number;
}

export interface FlowWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Picks the leftmost non-main display (e.g. `S2-L`) so Flow Chrome opens off the user's primary monitor.
 * Returns `null` on single-monitor setups (where Flow stays behind via `keepBehind: true`).
 */
export function pickLeftMonitorBounds(displays: FlowScreenInfo[]): FlowWindowBounds | null {
  const cleanScreens = (Array.isArray(displays) ? displays : []).filter(
    (d) =>
      d &&
      !d.isMain &&
      Number.isFinite(d.x) &&
      Number.isFinite(d.yTop) &&
      Number.isFinite(d.w) &&
      Number.isFinite(d.h) &&
      d.w >= 400 &&
      d.h >= 300
  );
  if (cleanScreens.length === 0) return null;
  cleanScreens.sort((a, b) => a.x - b.x || a.yTop - b.yTop);
  const d = cleanScreens[0];
  const width = Math.min(1440, Math.round(d.w));
  const height = Math.min(1000, Math.round(d.h));
  return {
    x: Math.round(d.x) || 0,
    y: Math.round(d.yTop) || 0,
    width,
    height,
  };
}

let leftMonitorCache: { at: number; bounds: FlowWindowBounds | null } | null = null;

/** Read-only display geometry lookup via AppKit `NSScreen.screens` (never touches Chrome or AppleScript app targets). */
export function detectLeftMonitorBounds(opts?: { platform?: string; force?: boolean }): FlowWindowBounds | null {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'darwin') return null;
  const now = Date.now();
  if (!opts?.force && leftMonitorCache && now >= leftMonitorCache.at && now - leftMonitorCache.at < 15_000) {
    return leftMonitorCache.bounds ? { ...leftMonitorCache.bounds } : null;
  }
  try {
    const out = execFileSync(
      '/usr/bin/osascript',
      [
        '-l',
        'JavaScript',
        '-e',
        'ObjC.import("AppKit"); const screens = $.NSScreen.screens; const count = screens.count; if (!count) { "[]"; } else { const primaryH = screens.objectAtIndex(0).frame.size.height; const out = []; for (let i = 0; i < count; i++) { const s = screens.objectAtIndex(i); const vf = s.visibleFrame; out.push({ isMain: i === 0, x: Math.round(vf.origin.x), yTop: Math.round(primaryH - (vf.origin.y + vf.size.height)), w: Math.round(vf.size.width), h: Math.round(vf.size.height) }); } JSON.stringify(out); }',
      ],
      { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const trimmed = String(out || '').trim();
    const parsed = trimmed ? JSON.parse(trimmed) : [];
    const bounds = pickLeftMonitorBounds(parsed);
    leftMonitorCache = { at: now, bounds };
    return bounds ? { ...bounds } : null;
  } catch {
    // Do NOT negatively cache transient osascript/WindowServer failures.
    return null;
  }
}

export function buildDedicatedFlowChromeSpawnSpec(opts: {
  chromeBin: string;
  cdpPort: number;
  profileDir: string;
  openUrl: string;
  platform?: string;
  appleSilicon?: boolean;
  hasArchBin?: boolean;
  windowBounds?: FlowWindowBounds | null;
}): FlowChromeSpawnSpec {
  const platform = opts.platform ?? process.platform;
  const appleSilicon = opts.appleSilicon !== undefined ? opts.appleSilicon : isAppleSiliconMac({ platform });
  const hasArchBin = opts.hasArchBin !== undefined ? opts.hasArchBin : platform === 'darwin' && fs.existsSync(ARCH_BIN);
  const wb = opts.windowBounds;
  const winFlags =
    wb &&
    Number.isFinite(wb.x) &&
    Number.isFinite(wb.y) &&
    Number.isFinite(wb.width) &&
    Number.isFinite(wb.height) &&
    wb.width > 0 &&
    wb.height > 0
      ? [`--window-position=${Math.round(wb.x) || 0},${Math.round(wb.y) || 0}`, `--window-size=${Math.round(wb.width)},${Math.round(wb.height)}`]
      : ['--window-size=1440,1000'];

  const chromeArgs = [
    `--remote-debugging-port=${opts.cdpPort}`,
    `--user-data-dir=${opts.profileDir}`,
    ...winFlags,
    '--mute-audio',
    ...(!appleSilicon ? ['--disable-accelerated-video-decode', '--disable-accelerated-video-encode'] : []),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=MacWebContentsOcclusionChecker',
    opts.openUrl,
  ];

  if (platform === 'darwin' && appleSilicon && hasArchBin) {
    return {
      command: ARCH_BIN,
      args: ['-arm64', opts.chromeBin, ...chromeArgs],
      arm64Wrapped: true,
      appleSilicon: true,
    };
  }

  return {
    command: opts.chromeBin,
    args: chromeArgs,
    arm64Wrapped: false,
    appleSilicon,
  };
}

async function startDedicatedFlowChrome(openUrl: string, opts: FlowChromeLaunchOptions = {}): Promise<FlowChromeLaunch> {
  if (flowChromeClosing) await flowChromeClosing;
  const httpBase = `http://127.0.0.1:${FLOW_DEDICATED_CDP_PORT}`;
  const profileDir = getFlowDedicatedProfileDir();
  const existing = await fetchJsonVersion(httpBase, 1200);
  if (existing?.webSocketDebuggerUrl) {
    return { ok: true, alreadyRunning: true, httpBase, profileDir };
  }
  const t0 = Date.now();
  // Open but too busy to answer: it is waited for. Another one would only leave a second Flow tab in it.
  while (await dedicatedFlowChromePid()) {
    const ver = await fetchJsonVersion(httpBase, 5000);
    if (ver?.webSocketDebuggerUrl) return { ok: true, alreadyRunning: true, httpBase, profileDir };
    if (Date.now() - t0 > FLOW_CHROME_START_MS) {
      const error = `El Chrome de Flow está abierto, pero no contesta desde hace ${Math.round(FLOW_CHROME_START_MS / 1000)} s.`;
      flowChromeLog(`⚠️ ${error}`);
      return { ok: false, httpBase, profileDir, error };
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const bin = findChromeExecutable();
  if (!bin) {
    return { ok: false, httpBase, profileDir, error: 'No se encontró Google Chrome instalado en la Mac.' };
  }
  fs.mkdirSync(profileDir, { recursive: true });
  const keepBehind = opts.keepBehind !== false;
  const front = keepBehind && currentPlatform() === 'darwin' ? await currentFrontAppPid().catch(() => 0) : 0;
  const launchSpec = buildDedicatedFlowChromeSpawnSpec({
    chromeBin: bin,
    cdpPort: FLOW_DEDICATED_CDP_PORT,
    profileDir,
    openUrl,
    windowBounds: detectLeftMonitorBounds({ force: true }),
  });
  let gone = '';
  for (let tries = 0; tries < 2; tries++) {
    gone = '';
    const child = spawn(launchSpec.command, launchSpec.args, { detached: true, stdio: 'ignore' });
    child.on('error', (e) => (gone = String(e?.message || e)));
    child.on('exit', (code) => (gone = gone || `se cerró al abrirse (código ${code})`));
    child.unref();
    const until = Date.now() + FLOW_CHROME_START_MS;
    while (Date.now() < until && !gone) {
      await new Promise((r) => setTimeout(r, 400));
      const ver = await fetchJsonVersion(httpBase, 1500);
      if (ver?.webSocketDebuggerUrl) {
        flowChromeOpenedAt = Date.now();
        flowChromeLog(
          `🌐 Chrome de Flow abierto${launchSpec.arm64Wrapped ? ' (arm64 nativo)' : ''}${keepBehind ? ' (oculto en segundo plano)' : ''} (tardó ${Math.max(
            1,
            Math.round((Date.now() - t0) / 1000)
          )} s).`
        );
        if (keepBehind && currentPlatform() === 'darwin') {
          const turn = ++frontTurn;
          const pid = await dedicatedFlowChromePid();
          if (pid && turn === frontTurn) {
            await hideAppByPid(pid).catch(() => {});
            if (front && front !== pid && turn === frontTurn) {
              const now = await currentFrontAppPid().catch(() => 0);
              if (now === pid && turn === frontTurn) {
                await bringToFront(front).catch(() => {});
              }
            }
          }
          void giveFrontBack(front, { hidePid: pid, turn }).catch(() => {});
        }
        return { ok: true, alreadyRunning: false, httpBase, profileDir };
      }
    }
    // still there and silent: a second one on the same profile would only hand its order over to it
    if (!gone) break;
    // it went at once: another one was still ending with this profile, or is there and slow to answer
    await new Promise((r) => setTimeout(r, 3000));
    const other = await fetchJsonVersion(httpBase, 5000);
    if (other?.webSocketDebuggerUrl) return { ok: true, alreadyRunning: true, httpBase, profileDir };
  }
  const error = gone
    ? `El Chrome de Flow no se pudo abrir: ${gone}.`
    : `El Chrome de Flow se abrió, pero no contestó en ${Math.round(FLOW_CHROME_START_MS / 1000)} s.`;
  flowChromeLog(`⚠️ ${error}`);
  return { ok: false, httpBase, profileDir, error };
}

export interface FlowCdpEndpoint {
  ok: boolean;
  /** HTTP origin when listening on TCP (e.g. http://127.0.0.1:9223) */
  httpBase?: string;
  /** Browser-level WebSocket URL (e.g. ws://127.0.0.1:9223/devtools/browser/...) */
  browserWsUrl?: string;
  source?: 'env' | 'config' | 'dedicated-flow-profile' | 'devtools-active-port' | 'default-9222';
  hint?: string;
}

export interface FlowCdpCheckResult {
  ready: boolean;
  source?: string;
  dedicatedProfileReady?: boolean;
  dedicatedProfileInitialized?: boolean;
  hint: string;
}

export interface FlowGateStatus {
  blocked: boolean;
  reason: string;
}

export interface FlowSendResult {
  ok: boolean;
  blocked?: boolean;
  blockedReason?: string;
  summaryText?: string;
  responseTail?: string;
  chatUrl?: string;
  projectUrl?: string;
  error?: string;
  /**
   * Required on every return path so TypeScript catches omissions (Skeptic R3 #2):
   * `false` = proven NOT sent (before clicking Start generation); `true` = sent or uncertain post-click.
   */
  sent: boolean;
}

export interface FlowMediaItem {
  name: string;
  imgSrc: string;
  isVideo: boolean;
}

const DEFAULT_CDP_HINT =
  'Activa «Depuración remota» en Chrome (abre chrome://inspect/#remote-debugging o inicia Chrome con --remote-debugging-port=9222) para que el servidor de la Mac opere Google Flow sin usar la extensión.';

/** Page-level mute guard injected into Flow tabs so hovering/previewing clips NEVER plays audio on the Mac. */
const FLOW_MUTE_GUARD_JS = `(() => {
  try {
    if (!window.__hmFlowMutedGuard) {
      window.__hmFlowMutedGuard = true;
      const muteEl = (el) => {
        if (!el) return;
        try { el.muted = true; el.defaultMuted = true; el.volume = 0; } catch {}
      };
      const mutedDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
      if (mutedDesc && mutedDesc.set) {
        Object.defineProperty(HTMLMediaElement.prototype, 'muted', {
          configurable: true,
          get() { return true; },
          set() { try { mutedDesc.set.call(this, true); } catch {} }
        });
      }
      const volDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume');
      if (volDesc && volDesc.set) {
        Object.defineProperty(HTMLMediaElement.prototype, 'volume', {
          configurable: true,
          get() { return 0; },
          set() { try { volDesc.set.call(this, 0); } catch {} }
        });
      }
      const origPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function(...args) {
        muteEl(this);
        return origPlay.apply(this, args);
      };
      for (const evt of ['play', 'playing', 'loadedmetadata', 'volumechange']) {
        document.addEventListener(evt, (e) => muteEl(e.target), true);
      }
      if (document.documentElement) {
        new MutationObserver(() => {
          document.querySelectorAll('video, audio').forEach(muteEl);
        }).observe(document.documentElement, { childList: true, subtree: true });
      }
    }
    document.querySelectorAll('video, audio').forEach((v) => { try { v.muted = true; v.volume = 0; } catch {} });
  } catch {}
})()`;

/** Reads Chrome's official DevToolsActivePort file if present and parses port + browser WS path. */
export function parseDevToolsActivePortFile(filePath: string): { port: number; wsPath: string } | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) return null;
    const port = Number(lines[0]);
    const wsPath = lines[1];
    if (!Number.isFinite(port) || port <= 0 || port > 65535 || !wsPath.startsWith('/')) return null;
    return { port, wsPath };
  } catch {
    return null;
  }
}

function readConfiguredCdpUrl(dataDir?: string): string {
  const envUrl = String(process.env.HUELLAS_CHROME_CDP_URL || '').trim();
  if (envUrl) return envUrl.replace(/\/+$/, '');
  if (!dataDir) return '';
  try {
    const cfgPath = path.join(dataDir, 'config.json');
    if (!fs.existsSync(cfgPath)) return '';
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return String(parsed?.flowAutoCdpUrl || parsed?.flowAuto?.cdpUrl || '').trim().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

async function fetchJsonVersion(httpBase: string, timeoutMs = 2000): Promise<{ webSocketDebuggerUrl?: string } | null> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`${httpBase.replace(/\/+$/, '')}/json/version`, { signal: ctl.signal });
    if (!r.ok) return null;
    const j: any = await r.json().catch(() => null);
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** Resolves the active official Chrome DevTools endpoint (no arbitrary port scanning). */
export async function resolveFlowCdpEndpoint(dataDir?: string): Promise<FlowCdpEndpoint> {
  const envUrl = String(process.env.HUELLAS_CHROME_CDP_URL || '').trim().replace(/\/+$/, '');
  if (envUrl) {
    if (/^wss?:\/\//i.test(envUrl)) {
      return { ok: true, browserWsUrl: envUrl, source: 'env' };
    }
    const ver = await fetchJsonVersion(envUrl);
    if (ver?.webSocketDebuggerUrl) {
      return { ok: true, httpBase: envUrl, browserWsUrl: ver.webSocketDebuggerUrl, source: 'env' };
    }
    return { ok: false, hint: `No responde HUELLAS_CHROME_CDP_URL (${envUrl}). ${DEFAULT_CDP_HINT}` };
  }

  const cfgUrl = readConfiguredCdpUrl(dataDir);
  if (cfgUrl) {
    if (/^wss?:\/\//i.test(cfgUrl)) {
      return { ok: true, browserWsUrl: cfgUrl, source: 'config' };
    }
    const ver = await fetchJsonVersion(cfgUrl);
    if (ver?.webSocketDebuggerUrl) {
      return { ok: true, httpBase: cfgUrl, browserWsUrl: ver.webSocketDebuggerUrl, source: 'config' };
    }
  }

  // Priority 2: Dedicated Huellas Master Flow Chrome profile (port 9223) — ZERO "Allow remote debugging?" prompts,
  // works 100% unattended from iPhone after one-time Google sign-in.
  const dedicatedBase = `http://127.0.0.1:${FLOW_DEDICATED_CDP_PORT}`;
  const verDedicated = await fetchJsonVersion(dedicatedBase, 3500);
  if (verDedicated?.webSocketDebuggerUrl) {
    return {
      ok: true,
      httpBase: dedicatedBase,
      browserWsUrl: verDedicated.webSocketDebuggerUrl,
      source: 'dedicated-flow-profile',
    };
  }
  // Once the dedicated Flow Chrome profile (port 9223) has been initialized, NEVER fall back to main Chrome's
  // DevToolsActivePort / port 9222 (connecting to 9222 triggers Chrome's "Allow remote debugging?" modal dialog!).
  if (isFlowDedicatedProfileInitialized()) {
    return {
      ok: false,
      hint: 'Perfil dedicado de Flow disponible (se abrirá automáticamente en puerto 9223 al pulsar Empezar, sin tocar Chrome principal).',
    };
  }

  // Standard Chrome macOS / Linux DevToolsActivePort written when user enables chrome://inspect/#remote-debugging
  const candidateFiles = [
    path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort'),
    path.join(os.homedir(), '.config', 'google-chrome', 'DevToolsActivePort'),
  ];
  for (const file of candidateFiles) {
    const parsed = parseDevToolsActivePortFile(file);
    if (!parsed) continue;
    const httpBase = `http://127.0.0.1:${parsed.port}`;
    const ver = await fetchJsonVersion(httpBase, 1500);
    if (ver?.webSocketDebuggerUrl) {
      return { ok: true, httpBase, browserWsUrl: ver.webSocketDebuggerUrl, source: 'devtools-active-port' };
    }
    // Chrome 136+ chrome://inspect/#remote-debugging exposes the browser WS directly even when /json/version is omitted
    const wsUrl = `ws://127.0.0.1:${parsed.port}${parsed.wsPath}`;
    return { ok: true, httpBase, browserWsUrl: wsUrl, source: 'devtools-active-port' };
  }

  // Standard documented default --remote-debugging-port=9222
  const defaultBase = 'http://127.0.0.1:9222';
  const ver9222 = await fetchJsonVersion(defaultBase, 1200);
  if (ver9222?.webSocketDebuggerUrl) {
    return { ok: true, httpBase: defaultBase, browserWsUrl: ver9222.webSocketDebuggerUrl, source: 'default-9222' };
  }

  return { ok: false, hint: DEFAULT_CDP_HINT };
}

export async function checkFlowCdpAvailability(dataDir?: string): Promise<FlowCdpCheckResult> {
  const initialized = isFlowDedicatedProfileInitialized();
  const ep = await resolveFlowCdpEndpoint(dataDir);
  if (!ep.ok || !ep.browserWsUrl) {
    return {
      ready: initialized,
      dedicatedProfileReady: false,
      dedicatedProfileInitialized: initialized,
      hint: initialized
        ? 'Perfil dedicado de Flow disponible (se abrirá automáticamente en puerto 9223 al pulsar Empezar, sin tocar Chrome principal).'
        : ep.hint || DEFAULT_CDP_HINT,
    };
  }
  const isDedicated = ep.source === 'dedicated-flow-profile';
  return {
    ready: true,
    source: ep.source,
    dedicatedProfileReady: isDedicated,
    dedicatedProfileInitialized: initialized,
    hint: isDedicated
      ? 'Chrome dedicado para Flow listo (puerto 9223 · 100% desatendido desde iPhone, sin diálogos ni extensión).'
      : initialized
      ? 'Perfil dedicado de Flow disponible (se abrirá automáticamente en puerto 9223 al pulsar Empezar).'
      : 'Chrome CDP detectado vía DevToolsActivePort (en la Mac pide «Permitir» la primera vez). Para usarlo desde el iPhone sin diálogos, abre una vez el Chrome dedicado de Flow e inicia sesión.',
  };
}

/** Minimal native-WebSocket Chrome DevTools Protocol client (zero npm dependencies, Node 22+). */
export class CdpConnection {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private eventListeners = new Map<string, Set<(params: any, sessionId?: string) => void>>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev: any) => {
      let msg: any;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data || ''));
      } catch {
        return;
      }
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) {
          p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          p.resolve(msg.result);
        }
        return;
      }
      if (msg.method) {
        const set = this.eventListeners.get(msg.method);
        if (set) {
          for (const fn of set) {
            try {
              fn(msg.params, msg.sessionId);
            } catch {}
          }
        }
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('Conexión CDP cerrada.'));
      }
      this.pending.clear();
    });
  }

  static connect(wsUrl: string, timeoutMs = 60000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const WS = (globalThis as any).WebSocket;
      if (typeof WS !== 'function') {
        reject(new Error('WebSocket nativo no disponible en este runtime de Node.'));
        return;
      }
      const ws = new WS(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        reject(new Error(`Tiempo agotado conectando a Chrome CDP (${wsUrl}).`));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new CdpConnection(ws));
      });
      ws.addEventListener('error', (err: any) => {
        clearTimeout(timer);
        reject(new Error(`Error conectando a Chrome CDP: ${String(err?.message || 'conexión rechazada')}`));
      });
    });
  }

  on(method: string, handler: (params: any, sessionId?: string) => void): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  send<T = any>(method: string, params: Record<string, any> = {}, sessionId?: string, timeoutMs = 30000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Conexión CDP cerrada.'));
    const id = this.nextId++;
    const payload: Record<string, any> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout en ${method} (${Math.round(timeoutMs / 1000)}s).`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        if (sharedFlowCdp?.conn === this) touchFlowChromeActivity();
        this.ws.send(JSON.stringify(payload));
      } catch (e: any) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(String(e?.message || e)));
      }
    });
  }

  isOpen(): boolean {
    return !this.closed && this.ws?.readyState === 1;
  }

  close() {
    this.closed = true;
    try {
      this.ws.close();
    } catch {}
  }
}

let sharedFlowCdp: { wsUrl: string; conn: CdpConnection } | null = null;

/** Why a production stops when a question about credits could not be answered with a no. */
export const CREDITS_QUESTION_OPEN =
  'Flow pregunta si puede gastar créditos y no encontré su botón para decir que no. Dile que no en la ventana de Flow y pulsa «Retomar».';

/** Baseline credit cost per video on Omni 1.2 Flash (verified 12/26/2026 with Deep Thinking ON). */
export const FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO = 24;

export interface FlowDeepThinkingCheck {
  status: 'already_on' | 'enabled' | 'not_found' | 'failed';
  note?: string;
}

/** Classifies Flow's composer mode trigger text (`Deep thinkingsettings_2`, `Standardsettings_2`, or unknown). */
export function classifyFlowDeepThinkingTrigger(text: string): 'on' | 'off' | 'unknown' {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return 'unknown';
  const hasDeep = /deep\s+thinking/i.test(s);
  const hasStd = /(?:^|[^a-z]|checked)standard(?=$|\s|settings_|[^a-z])/i.test(s);
  if (hasDeep && !hasStd) return 'on';
  if (hasStd && !hasDeep) return 'off';
  return 'unknown';
}

export interface ParsedFlowCreditsPrompt {
  credits: number;
  count: number | null;
  perItem: number | null;
}

export interface DirectGalleryTileSnapshot {
  /** Stable media identity key (preferring permanent tile/asset ID or canonical media URL). */
  key: string;
  /** Skeptic #3: all associated keys (e.g. thumbnail imgSrc + video src + poster) so an old tile transitioning from thumbnail to video NEVER appears new. */
  altKeys?: string[];
  /** Visible tile label / aria-label used to locate and download the card. */
  label: string;
  /** Detected media kind on the tile. */
  kind: 'image' | 'video' | 'unknown';
  /** True only once the tile has finished rendering (not loading/pending). */
  ready: boolean;
  /** Direct image URL when kind === 'image'. */
  imgSrc?: string;
  /** Viewport top coordinate (px) used to distinguish newly inserted top-row cards from lower lazy-hydrated cards. */
  topY?: number;
}

export type DirectGalleryPickResult =
  | { status: 'waiting' }
  | { status: 'ok'; item: DirectGalleryTileSnapshot }
  | { status: 'ambiguous'; reason: string; newKeys: string[] };

/**
 * Pure gallery-diff picker for Flow Direct Prompting mode.
 * - NEVER picks any tile whose key OR any altKey (thumbnail/poster/video src) was already present in `beforeKeys`.
 * - Stops with `ambiguous` (never guesses) if >1 new tile appears, or if the single ready new tile has a missing key or wrong/unknown kind.
 */
export function pickUniqueNewDirectGalleryItem(
  beforeKeys: ReadonlySet<string>,
  afterTiles: DirectGalleryTileSnapshot[],
  expectedKind: 'image' | 'video'
): DirectGalleryPickResult {
  // Unified Flow gallery rule: newly generated cards ALWAYS appear in the top row of the gallery
  // (`topY <= minGalleryY + 40`). In long projects (60+ cards), inserting 1 card at the top shifts
  // the grid and causes old lazy-loaded cards in lower rows (`topY >> minGalleryY + 40`) to hydrate
  // into the DOM; ignore lower-row shifted cards completely while staying 100% fail-closed on the top row.
  const yVals = afterTiles
    .map((t) => (typeof t.topY === 'number' && Number.isFinite(t.topY) ? t.topY : null))
    .filter((v): v is number => v !== null);
  const minGalleryY = yVals.length > 0 ? Math.min(...yVals) : null;
  // Skeptic R1 #2: when geometry is present (`minGalleryY !== null`), NEVER accept a candidate lacking valid `topY`!
  const isInTopRow = (tile: DirectGalleryTileSnapshot): boolean => {
    if (minGalleryY === null) return true;
    return typeof tile?.topY === 'number' && Number.isFinite(tile.topY) && tile.topY <= minGalleryY + 40;
  };

  const seen = new Set<string>();
  const newTiles: DirectGalleryTileSnapshot[] = [];
  for (const tile of afterTiles) {
    if (!isInTopRow(tile)) continue;
    const k = String(tile?.key || '').trim();
    const alts = Array.isArray(tile?.altKeys)
      ? tile.altKeys.map((a) => String(a || '').trim()).filter(Boolean)
      : [];
    if (!k) {
      if (tile?.ready) {
        return {
          status: 'ambiguous',
          reason: 'Apareció una tarjeta nueva sin identificador verificable en Flow: se detiene sin adivinar.',
          newKeys: [],
        };
      }
      continue;
    }
    if (beforeKeys.has(k) || alts.some((ak) => beforeKeys.has(ak)) || seen.has(k)) continue;
    seen.add(k);
    newTiles.push(tile);
  }
  if (newTiles.length === 0) return { status: 'waiting' };
  // When waiting for a generated video (mode Video + 0 cr already verified before click), stray uploaded/lazy
  // image tiles may appear before the video finishes generating (45-90 s): keep waiting until a new video tile arrives.
  if (expectedKind === 'video' && newTiles.every((t) => t.kind === 'image')) {
    return { status: 'waiting' };
  }
  if (newTiles.length > 1) {
    // When waiting for a generated video, Flow may simultaneously hydrate an uploaded opening-frame image
    // or lazy image thumbnails in the top row. If strictly 1 new top-row tile is of kind 'video' and all other
    // new top-row tiles are strictly 'image', select that unique video tile (still fail closed on >1 videos!).
    if (expectedKind === 'video') {
      const matchingVideos = newTiles.filter((t) => t.kind === 'video');
      const allOthersAreImages = newTiles.every((t) => t.kind === 'video' || t.kind === 'image');
      if (matchingVideos.length === 1 && allOthersAreImages) {
        const cand = matchingVideos[0];
        return cand.ready ? { status: 'ok', item: cand } : { status: 'waiting' };
      }
    }
    return {
      status: 'ambiguous',
      reason: `Aparecieron ${newTiles.length} tarjetas nuevas en Flow a la vez: se detiene sin adivinar cuál corresponde a este pedido.`,
      newKeys: newTiles.map((t) => t.key),
    };
  }
  const only = newTiles[0];
  if (!only.ready) return { status: 'waiting' };
  if (only.kind !== expectedKind) {
    return {
      status: 'ambiguous',
      reason: `La tarjeta nueva en Flow es de tipo «${only.kind}» y se esperaba «${expectedKind}»: se detiene sin adivinar.`,
      newKeys: [only.key],
    };
  }
  return { status: 'ok', item: only };
}

export type FlowDisplayedCreditCheck =
  | { ok: true; credits: number }
  | { ok: false; credits: number | null; reason: string };

export const FLOW_EDITOR_EXCLUDE_SELECTOR = '[role="textbox"], [contenteditable="true"], textarea, input';

export interface FlowRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Pure geometric anchor check: true when two bounding rects are within `maxDistPx` horizontally and vertically. */
export function isOverlayAnchoredNear(overlayRect: FlowRect, anchorRect: FlowRect, maxDistPx = 240): boolean {
  const dx = Math.max(0, overlayRect.left - anchorRect.right, anchorRect.left - overlayRect.right);
  const dy = Math.max(0, overlayRect.top - anchorRect.bottom, anchorRect.top - overlayRect.bottom);
  return Number.isFinite(dx) && Number.isFinite(dy) && dx <= maxDistPx && dy <= maxDistPx;
}

/** Pure decision helper: opens Flow's `Settings trigger` popup whenever price, Lower Priority, or required mode still needs confirmation. */
export function shouldOpenFlowSettingsPopup(opts: {
  inlineHasCredits: boolean;
  tooltipHasCredits: boolean;
  requireLowerPriority: boolean;
  requireVideoMode?: boolean;
  requireImageMode?: boolean;
  selectedModeText: string;
}): boolean {
  if (opts.requireLowerPriority && !/lower\s+priority/i.test(String(opts.selectedModeText || ''))) {
    return true;
  }
  if (opts.requireImageMode && !doesFlowSettingsTriggerMatchMode(opts.selectedModeText, 'image')) {
    return true;
  }
  if (opts.requireVideoMode && !doesFlowSettingsTriggerMatchMode(opts.selectedModeText, 'video')) {
    return true;
  }
  return !opts.inlineHasCredits && !opts.tooltipHasCredits;
}

export interface FlowZeroCreditSnapshot {
  buttonText: string;
  buttonAriaLabel: string;
  selectedModeText: string;
  /** Visible hover tooltip text on Flow's `Start generation` button (e.g. "Generating will use 0 credits"). */
  buttonTooltipText?: string;
  /** Visible text of Flow Direct Prompting's `Settings trigger` overlay panel (e.g. "... Generating will use 0 credits"). */
  settingsPopupText?: string;
  /** Diagnostic flag ONLY (never authorizes generation): true when Flow is in Agent mode with no visible price control. */
  inAgentModeWithoutPrice?: boolean;
  requireLowerPriority?: boolean;
  /** Skeptic #3: when true, requires confirmed Video mode in selectedModeText (never Image / Nano Banana). */
  requireVideoMode?: boolean;
  /** Symmetric guard: when true, requires confirmed Image mode (Nano Banana / Image) and rejects Video / Veo / Omni / Lower Priority. */
  requireImageMode?: boolean;
}

/** Pure check: verifies that Flow's closed `Settings trigger` button text matches the requested Direct Prompting mode. */
export function doesFlowSettingsTriggerMatchMode(text: string, mode: 'image' | 'video'): boolean {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return false;
  const withoutTransition = s.replace(/\b(?:frames?|image)\s+to\s+video\b/gi, 'video');
  const hasImage = /\b(?:nano\s+banana|imagen|image)\b/i.test(withoutTransition);
  const hasVideoModel = /\b(?:video|veo|omni)\b/i.test(withoutTransition);
  const hasVideoConflict = hasVideoModel || /\blower\s+priority\b/i.test(withoutTransition);
  if (mode === 'image') return hasImage && !hasVideoConflict;
  return hasVideoModel && !hasImage;
}

const ALLOWED_DIRECT_IMAGE_MODE_LABELS = new Set([
  'image',
  'image image',
  'images',
  'imagen',
  'imágenes',
  'imagenes',
  'text to image',
]);
const ALLOWED_DIRECT_VIDEO_MODE_LABELS = new Set([
  'video',
  'videocam video',
  'videos',
  'frames to video',
  'image to video',
  'text to video',
  'video from frames',
]);

/**
 * Returns true if the Settings trigger text explicitly shows an INCOMPATIBLE aspect ratio from what was requested
 * (e.g. `crop_16_9` / `crop_landscape` / `16:9` / `landscape` / `1:1` / `crop_square` when `'9:16'` was requested,
 * or `crop_9_16` / `crop_portrait` / `9:16` / `portrait` / `1:1` / `crop_square` when `'16:9'` was requested).
 */
export function hasFlowTriggerContradictoryAspectRatio(text: string, aspectRatio?: '16:9' | '9:16'): boolean {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s || !aspectRatio) return false;
  // Any explicit numeric ratio `W:H` or `crop_W_H` other than the requested one is contradictory (e.g. `1:1`, `4:3`, `crop_square`)
  const explicitSquareOrOther = /\b(?:crop_square|square)\b/i.test(s);
  if (explicitSquareOrOther) return true;
  const ratioRe = /(?:crop_(\d+)_(\d+)|\b(\d+)\s*:\s*(\d+)\b)/gi;
  let m: RegExpExecArray | null;
  while ((m = ratioRe.exec(s)) !== null) {
    const w = m[1] || m[3];
    const h = m[2] || m[4];
    if (`${w}:${h}` !== aspectRatio) return true;
  }
  if (aspectRatio === '9:16') return /(?:crop_16_9|crop_landscape|\b16\s*:\s*9\b|\blandscape\b)/i.test(s);
  if (aspectRatio === '16:9') return /(?:crop_9_16|crop_portrait|\b9\s*:\s*16\b|\bportrait\b)/i.test(s);
  return false;
}

/**
 * Positive fail-closed check for an already-configured Image Settings trigger (e.g. "🍌 Nano Banana 3 crop_9_16 x1").
 * Used ONLY for `mode === 'image'` (never relaxes `video` or `Frames` confirmation): requires explicit image model,
 * explicit `x1` without `x2..x9`, and exact aspect ratio match when requested.
 */
export function isFlowTriggerAlreadyExactForImage(text: string, aspectRatio?: '16:9' | '9:16'): boolean {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return false;
  if (!doesFlowSettingsTriggerMatchMode(s, 'image')) return false;
  if (!/\bx\s*1\b/i.test(s) || /\bx\s*[2-9]\b/i.test(s)) return false;
  if (hasFlowTriggerContradictoryAspectRatio(s, aspectRatio)) return false;
  if (aspectRatio === '9:16') {
    if (!/(?:crop_9_16|crop_portrait|\b9\s*:\s*16\b|\bportrait\b)/i.test(s)) return false;
  } else if (aspectRatio === '16:9') {
    if (!/(?:crop_16_9|crop_landscape|\b16\s*:\s*9\b|\blandscape\b)/i.test(s)) return false;
  }
  return true;
}

/**
 * Positive fail-closed check for an already-configured Video Settings trigger
 * (e.g. "Veo 3.1 - Lite [Lower Priority] crop_9_16 8s x1"): requires explicit video model without image conflict,
 * explicit `x1` without `x2..x9`, exact aspect ratio match when requested, and explicit `Lower Priority` when required.
 * Caller MUST ALSO verify Frames mode (`framesConfirmed || composerHasStartFrameChip`).
 */
export function isFlowTriggerAlreadyExactForVideo(
  text: string,
  aspectRatio?: '16:9' | '9:16',
  preferLowerPriority = false
): boolean {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return false;
  if (!doesFlowSettingsTriggerMatchMode(s, 'video')) return false;
  if (!/\bx\s*1\b/i.test(s) || /\bx\s*[2-9]\b/i.test(s)) return false;
  if (hasFlowTriggerContradictoryAspectRatio(s, aspectRatio)) return false;
  if (aspectRatio === '9:16') {
    if (!/(?:crop_9_16|crop_portrait|\b9\s*:\s*16\b|\bportrait\b)/i.test(s)) return false;
  } else if (aspectRatio === '16:9') {
    if (!/(?:crop_16_9|crop_landscape|\b16\s*:\s*9\b|\blandscape\b)/i.test(s)) return false;
  }
  if (preferLowerPriority && !/\blower\s+priority\b/i.test(s)) return false;
  return true;
}

export interface FlowComposerNodeLike {
  parentElement: FlowComposerNodeLike | null;
  querySelectorAll: (selector: string) => Iterable<any> | ArrayLike<any>;
}

/**
 * Finds the unique active composer root owning `anchor` (`Settings trigger`), failing CLOSED (`null`) if:
 * - climbing enters a shared ancestor containing >1 `Settings trigger` or >1 textbox, OR
 * - our own composer's textbox is hidden/loading (never climbs past a hidden textbox to borrow another composer's Start chip!).
 */
export function findFlowComposerRootForSettingsTrigger<T extends FlowComposerNodeLike>(
  anchor: T | null | undefined,
  isVisible: (el: any) => boolean
): T | null {
  let cur: any = anchor && anchor.parentElement;
  for (let d = 0; cur && d < 8; d += 1, cur = cur.parentElement) {
    const triggers = Array.from(cur.querySelectorAll('button[aria-label="Settings trigger"]'));
    if (triggers.length > 1) return null;
    const allBoxes = Array.from(cur.querySelectorAll('[role="textbox"], [data-slate-editor="true"]'));
    if (allBoxes.length > 1) return null;
    if (allBoxes.length === 1) {
      return isVisible(allBoxes[0]) ? (cur as T) : null;
    }
  }
  return null;
}

/** Strips known leading Material/Google-Symbols icon ligatures (e.g. "image Image" -> "Image", "photo_library Image" -> "Image"). */
function stripMaterialIconPrefix(raw: string): string {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:image|videocam|photo|photo_library|add_photo_alternate|image_search|collections|movie|movie_creation|smart_display|crop_free|crop_16_9|crop_9_16|crop_portrait|crop_landscape|aspect_ratio|chrome_extension)\s+(?=\S)/i, '')
    .trim();
}

export interface StartPickerPaneLike {
  id?: string;
  isCdkOrPopper?: boolean;
  hasMediaPickerSignal?: boolean;
  contains?: (other: any) => boolean;
}

/**
 * Shared pure helper (also serialized verbatim into the browser eval in `attachApprovedOpeningImageDirect` so test
 * and runtime execute the exact same decision logic!):
 * - If `startControlsId` is declared by the Start chip (`aria-controls` / `aria-owns`), restricts strictly to that pane.
 * - Otherwise requires newly opened top-level `.cdk-overlay-pane` / `[data-radix-popper-content-wrapper]` panes that
 *   carry a positive Flow Start/media-picker signal (`hasMediaPickerSignal`), ignoring unrelated dialogs.
 * - Deduplicates nested panes and fails closed if >1 distinct matching top-level pane or >1 unique upload button exists.
 */
export function resolveUniqueStartPickerUploadCandidate<TPane extends StartPickerPaneLike, TBtn>(
  newPanes: TPane[],
  findUploadButtonsInPane: (pane: TPane) => TBtn[],
  startControlsId = ''
): { pickerOpen: boolean; pendingOverlay: boolean; ambiguous: boolean; button: TBtn | null } {
  const dedupTop = (panes: TPane[]) =>
    panes.filter((p, idx) => !panes.some((other, j) => j !== idx && typeof other?.contains === 'function' && other.contains(p)));
  // Resolve explicit aria-controls / aria-owns BEFORE deduplicating nested containers so an inner dialog ID is never dropped!
  const topAll = dedupTop(newPanes);
  if (!startControlsId) {
    // Without explicit aria-controls, if >1 distinct CDK/popper overlay is open simultaneously (even if one is still
    // loading media cues), we cannot prove which belongs to Start — fail closed as ambiguous!
    const topCdk = topAll.filter((p) => Boolean(p.isCdkOrPopper));
    if (topCdk.length > 1) return { pickerOpen: true, pendingOverlay: false, ambiguous: true, button: null };
  }
  const ownedPanes = startControlsId
    ? dedupTop(newPanes.filter((p) => p.id === startControlsId))
    : topAll.filter((p) => Boolean(p.isCdkOrPopper) && Boolean(p.hasMediaPickerSignal));
  if (ownedPanes.length === 0) {
    // Distinguish "no overlay opened at all" from "a new CDK/popper overlay is already open & still loading media cues"
    const pendingOverlay = topAll.some((p) => Boolean(p.isCdkOrPopper));
    return { pickerOpen: false, pendingOverlay, ambiguous: false, button: null };
  }
  if (ownedPanes.length > 1) return { pickerOpen: true, pendingOverlay: false, ambiguous: true, button: null };
  const uniqueBtns = new Set<TBtn>();
  for (const btn of findUploadButtonsInPane(ownedPanes[0])) uniqueBtns.add(btn);
  if (uniqueBtns.size > 1) return { pickerOpen: true, pendingOverlay: false, ambiguous: true, button: null };
  if (uniqueBtns.size === 0) return { pickerOpen: true, pendingOverlay: false, ambiguous: false, button: null };
  return { pickerOpen: true, pendingOverlay: false, ambiguous: false, button: [...uniqueBtns][0] };
}

/**
 * Pure guard for Flow Settings controls: rejects submit/reset buttons (including untyped `<button>` whose
 * effective `.type` defaults to `'submit'` inside a `<form>`), action buttons, and non-selector controls.
 */
export function isSafeFlowSettingsControl(meta: {
  text?: string;
  ariaLabel?: string;
  tagName?: string;
  effectiveType?: string;
  attrType?: string;
  role?: string;
  hasSelectionAttr?: boolean;
}): boolean {
  const combined = `${String(meta.text || '')} ${String(meta.ariaLabel || '')}`.replace(/\s+/g, ' ').trim();
  if (/\b(?:generate|crear|start\s+generation|arrow_forward|send|submit|download|delete|settings\s+trigger)\b/i.test(combined)) {
    return false;
  }
  const tag = String(meta.tagName || '').toLowerCase();
  const effType = String(meta.effectiveType || meta.attrType || '').toLowerCase();
  const attrType = String(meta.attrType || '').toLowerCase();
  if (effType === 'submit' || effType === 'reset' || attrType === 'submit' || attrType === 'reset') {
    return false;
  }
  const role = String(meta.role || '').toLowerCase();
  const isRoleSel = role === 'tab' || role === 'radio' || role === 'option' || role === 'menuitemradio' || role === 'menuitem';
  if (!isRoleSel && !(tag === 'button' && effType === 'button' && Boolean(meta.hasSelectionAttr))) {
    return false;
  }
  return true;
}

/**
 * Skeptic R2 #2: pure guard ensuring direct-mode option selection inside the opened Settings popup
 * ONLY accepts explicit selector controls (NEVER submit buttons) with EXACT match against allowed mode labels.
 */
export function isSafeDirectModeOption(
  text: string,
  ariaLabel: string,
  mode: 'image' | 'video',
  controlMeta?: { tagName?: string; type?: string; role?: string; hasSelectionAttr?: boolean }
): boolean {
  const txt = String(text || '').replace(/\s+/g, ' ').trim();
  const aria = String(ariaLabel || '').replace(/\s+/g, ' ').trim();
  const combined = `${txt} ${aria}`.trim();
  if (!txt) return false;
  if (/\b(?:generate|crear|start\s+generation|arrow_forward|send|submit|download|delete|settings\s+trigger)\b/i.test(combined)) {
    return false;
  }
  if (controlMeta) {
    const tag = String(controlMeta.tagName || '').toLowerCase();
    const type = String(controlMeta.type || '').toLowerCase();
    const role = String(controlMeta.role || '').toLowerCase();
    if (tag === 'button' && (type === 'submit' || type === '')) {
      // A <button> without type defaults to submit in forms; allow ONLY if explicitly marked as selector role or selection state.
      const isSelectorRole = role === 'tab' || role === 'radio' || role === 'option' || role === 'menuitemradio' || role === 'menuitem';
      if (!isSelectorRole && !controlMeta.hasSelectionAttr) return false;
      if (type === 'submit') return false;
    }
    if (type === 'submit') return false;
    const isAllowedSelector =
      role === 'tab' ||
      role === 'radio' ||
      role === 'option' ||
      role === 'menuitemradio' ||
      role === 'menuitem' ||
      (tag === 'button' && type === 'button' && Boolean(controlMeta.hasSelectionAttr));
    if (!isAllowedSelector) return false;
  }
  const normalized = txt.toLowerCase();
  const stripped = stripMaterialIconPrefix(txt).toLowerCase();
  return mode === 'image'
    ? ALLOWED_DIRECT_IMAGE_MODE_LABELS.has(normalized) || ALLOWED_DIRECT_IMAGE_MODE_LABELS.has(stripped)
    : ALLOWED_DIRECT_VIDEO_MODE_LABELS.has(normalized) || ALLOWED_DIRECT_VIDEO_MODE_LABELS.has(stripped);
}

// Strictly line-scoped ([ \t], never crossing \r\n): prefix labels ("Used: 0 credits") MUST be stripped BEFORE suffix labels ("0 credits used")
// so "Generate 24 credits\nUsed: 0 credits" can NEVER collapse into removing "24 credits Used".
const FLOW_BALANCE_PREFIX_RE =
  /\b(?:balance|saldo|used|usados?|remaining|restantes?|left|available|disponibles?)[: \t]+\d+(?:[.,]\d+)?[ \t]*(?:cr[eé]ditos?|credits?|cr)\b/gi;
const FLOW_BALANCE_SUFFIX_RE =
  /\b\d+(?:[.,]\d+)?[ \t]*(?:cr[eé]ditos?|credits?|cr)[ \t]+(?:used|usados?|remaining|restantes?|left|available|disponibles?)\b/gi;
const FLOW_CREDIT_AMOUNT_RE = /\b(\d+(?:[.,]\d+)?)[ \t]*(?:cr[eé]ditos?|credits?|cr)\b/gi;

function stripFlowBalanceCounters(raw: string): string {
  return String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.replace(FLOW_BALANCE_PREFIX_RE, ' ').replace(FLOW_BALANCE_SUFFIX_RE, ' '))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractCreditAmounts(raw: string): number[] {
  const out: number[] = [];
  for (const m of raw.matchAll(FLOW_CREDIT_AMOUNT_RE)) {
    const val = Number(m[1].replace(',', '.'));
    if (Number.isFinite(val) && val >= 0) out.push(val);
  }
  return out;
}

function cleanAndCheckCreditField(raw: string): { clean: string; amounts: number[]; positives: number[] } {
  const clean = stripFlowBalanceCounters(raw);
  const amounts = extractCreditAmounts(clean);
  const positives = amounts.filter((v) => v > 0);
  return { clean, amounts, positives };
}

/**
 * Hard safety check for the EXACT generation button about to be clicked in Flow:
 * - Cleans and checks buttonText, buttonAriaLabel, buttonTooltipText, settingsPopupText, and selectedModeText
 *   EACH SEPARATELY, stripping prefix counters ("Used: 0 credits") BEFORE suffix counters ("0 credits used") per line
 *   so a label can never swallow a real price.
 * - Rejects ANY positive credit amount or ANY ambiguous multi-price reading (>1 distinct amount).
 * - Requires explicit "0 credits" inside buttonText, buttonAriaLabel, buttonTooltipText, OR settingsPopupText
 *   (never from selectedModeText alone, containers, balances, or prompt editor text).
 * - NEVER bypasses the explicit 0-credit check in Agent mode.
 * - When requireLowerPriority is true, checks ONLY the currently SELECTED mode text (`selectedModeText`)
 *   and rejects empty, ambiguous, or competing paid-mode labels (e.g. Omni/Fast/Quality/Turbo). Unselected
 *   alternative labels elsewhere in the settings popup prose are NOT treated as the active model.
 */
export function verifyFlowZeroCreditsSnapshot(snap: FlowZeroCreditSnapshot): FlowDisplayedCreditCheck {
  const textCheck = cleanAndCheckCreditField(snap.buttonText);
  const ariaCheck = cleanAndCheckCreditField(snap.buttonAriaLabel);
  const tooltipCheck = cleanAndCheckCreditField(snap.buttonTooltipText || '');
  const popupCheck = cleanAndCheckCreditField(snap.settingsPopupText || '');
  const modeCheck = cleanAndCheckCreditField(snap.selectedModeText);

  const allPositive = [
    ...textCheck.positives,
    ...ariaCheck.positives,
    ...tooltipCheck.positives,
    ...popupCheck.positives,
    ...modeCheck.positives,
  ];
  if (allPositive.length > 0) {
    const maxPos = Math.max(...allPositive);
    return {
      ok: false,
      credits: maxPos,
      reason: `Flow muestra ${maxPos} créditos en el botón, aviso o modo seleccionado (se exige 0 créditos): se detiene sin generar.`,
    };
  }
  const distinctAmounts = new Set([
    ...textCheck.amounts,
    ...ariaCheck.amounts,
    ...tooltipCheck.amounts,
    ...popupCheck.amounts,
    ...modeCheck.amounts,
  ]);
  if (distinctAmounts.size > 1) {
    return {
      ok: false,
      credits: null,
      reason: 'Flow muestra más de un importe de créditos distinto (precio ambiguo): se detiene sin generar.',
    };
  }
  const hasExplicitZero =
    textCheck.amounts.includes(0) ||
    ariaCheck.amounts.includes(0) ||
    tooltipCheck.amounts.includes(0) ||
    popupCheck.amounts.includes(0);
  if (!hasExplicitZero) {
    if (snap.inAgentModeWithoutPrice === true) {
      return {
        ok: false,
        credits: null,
        reason:
          'Flow está en modo Agent y no muestra «0 créditos» antes de generar: cambia a modo directo (/image, /video o /animate) con Lower Priority para confirmar 0 créditos. Se detiene por seguridad sin generar.',
      };
    }
    return {
      ok: false,
      credits: null,
      reason: 'No se pudo confirmar «0 créditos» en el botón o panel de generación de Flow: se detiene por seguridad sin generar.',
    };
  }
  if (snap.requireLowerPriority) {
    const modeClean = modeCheck.clean;
    if (!modeClean || !/lower\s+priority/i.test(modeClean)) {
      return {
        ok: false,
        credits: null,
        reason: 'No se pudo confirmar «Lower Priority» como el modo SELECCIONADO en Flow: se detiene por seguridad sin generar.',
      };
    }
    if (/\b(?:omni|fast|quality|turbo)\b/i.test(modeClean)) {
      return {
        ok: false,
        credits: null,
        reason: 'El modo seleccionado en Flow es ambiguo o incluye una opción de pago (Omni/Fast/Quality): se detiene por seguridad sin generar.',
      };
    }
  }
  const modeErr = checkFlowRequiredMode(snap, modeCheck.clean, 0);
  if (modeErr) return modeErr;
  return { ok: true, credits: 0 };
}

function checkFlowRequiredMode(
  snap: Pick<FlowZeroCreditSnapshot, 'requireVideoMode' | 'requireImageMode'>,
  modeClean: string,
  credits: number
): FlowDisplayedCreditCheck | null {
  if (snap.requireVideoMode && snap.requireImageMode) {
    return {
      ok: false,
      credits,
      reason: 'Configuración contradictoria de modo Imagen y Video en Flow: se detiene sin generar.',
    };
  }
  if (snap.requireVideoMode && !doesFlowSettingsTriggerMatchMode(modeClean, 'video')) {
    return {
      ok: false,
      credits,
      reason: 'No se pudo confirmar modo Video seleccionado en Flow antes de autorizar créditos: se detiene sin generar.',
    };
  }
  if (snap.requireImageMode && !doesFlowSettingsTriggerMatchMode(modeClean, 'image')) {
    return {
      ok: false,
      credits,
      reason: 'No se pudo confirmar modo Imagen (Nano Banana) seleccionado en Flow antes de generar: se detiene sin generar.',
    };
  }
  return null;
}

/**
 * Pure verifier for bounded-credit Flow Direct Prompting (e.g., short videos authorized up to <= 24 cr/clip).
 * - When maxCredits <= 0: strictly delegates to verifyFlowZeroCreditsSnapshot (0 cr only).
 * - When maxCredits > 0:
 *   - Fails closed if price is missing, unreadable, in Agent mode without price, or ambiguous (>1 distinct amount).
 *   - Rejects any cost > maxCredits (e.g. > 24 cr) so the owner is alerted before spending.
 *   - Returns exact parsed integer `credits` (0..maxCredits) so the caller can count spent credits accurately.
 */
export function verifyFlowCreditsBudgetSnapshot(
  snap: FlowZeroCreditSnapshot,
  opts: { maxCredits?: number } = {}
): FlowDisplayedCreditCheck {
  const maxCredits = Math.max(0, Math.floor(Number(opts.maxCredits) || 0));
  if (maxCredits <= 0) return verifyFlowZeroCreditsSnapshot(snap);

  const textCheck = cleanAndCheckCreditField(snap.buttonText);
  const ariaCheck = cleanAndCheckCreditField(snap.buttonAriaLabel);
  const tooltipCheck = cleanAndCheckCreditField(snap.buttonTooltipText || '');
  const popupCheck = cleanAndCheckCreditField(snap.settingsPopupText || '');
  const modeCheck = cleanAndCheckCreditField(snap.selectedModeText);

  const distinctAmounts = new Set([
    ...textCheck.amounts,
    ...ariaCheck.amounts,
    ...tooltipCheck.amounts,
    ...popupCheck.amounts,
    ...modeCheck.amounts,
  ]);
  if (distinctAmounts.size > 1) {
    return {
      ok: false,
      credits: null,
      reason: 'Flow muestra más de un importe de créditos distinto (precio ambiguo): se detiene sin generar.',
    };
  }
  const primaryAmounts = new Set([
    ...textCheck.amounts,
    ...ariaCheck.amounts,
    ...tooltipCheck.amounts,
    ...popupCheck.amounts,
  ]);
  if (primaryAmounts.size === 0) {
    if (snap.inAgentModeWithoutPrice === true) {
      return {
        ok: false,
        credits: null,
        reason:
          'Flow está en modo Agent y no muestra el costo en créditos antes de generar: pasa a modo directo para confirmar el precio (máx. ' +
          `${maxCredits} cr). Se detiene por seguridad sin generar.`,
      };
    }
    return {
      ok: false,
      credits: null,
      reason: `No se pudo leer el costo en créditos en Flow (máx. ${maxCredits} cr): se detiene por seguridad sin generar.`,
    };
  }
  const cost = [...primaryAmounts][0];
  if (cost > maxCredits) {
    return {
      ok: false,
      credits: cost,
      reason: `Flow pide ${cost} créditos por este clip (máximo autorizado: ${maxCredits} cr): se detiene para avisar al dueño.`,
    };
  }
  if (snap.requireLowerPriority) {
    const modeClean = modeCheck.clean;
    if (!modeClean || !/lower\s+priority/i.test(modeClean)) {
      return {
        ok: false,
        credits: cost,
        reason: 'No se pudo confirmar «Lower Priority» como el modo SELECCIONADO en Flow: se detiene por seguridad sin generar.',
      };
    }
  }
  const modeErr = checkFlowRequiredMode(snap, modeCheck.clean, cost);
  if (modeErr) return modeErr;
  return { ok: true, credits: cost };
}

/**
 * Backwards-compatible text helper: strips used/remaining counters and allows ONLY explicit 0 credits with no positive charge.
 */
export function classifyFlowDisplayedCreditCost(text: string): FlowDisplayedCreditCheck {
  const s = stripFlowBalanceCounters(text);
  if (!s) {
    return {
      ok: false,
      credits: null,
      reason: 'No se pudo leer «0 créditos» en la pantalla de Flow: se detiene por seguridad sin generar.',
    };
  }
  const amounts = extractCreditAmounts(s);
  const positives = amounts.filter((v) => v > 0);
  if (positives.length > 0) {
    const maxPos = Math.max(...positives);
    return {
      ok: false,
      credits: maxPos,
      reason: `Flow muestra ${maxPos} créditos en pantalla (se exige 0 créditos en Lower Priority): se detiene sin generar.`,
    };
  }
  if (amounts.includes(0)) {
    return { ok: true, credits: 0 };
  }
  return {
    ok: false,
    credits: null,
    reason: 'No se pudo leer «0 créditos» en la pantalla de Flow: se detiene por seguridad sin generar.',
  };
}

/** Parses Flow's credit confirmation message (e.g. «Generate 2 videos, costing 48 credits?»). */
export function parseFlowCreditsPrompt(text: string): ParsedFlowCreditsPrompt | null {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  // Collect ALL credit amounts mentioned in the card and use the MAXIMUM (Skeptic R3 #1:
  // e.g. «Precio anterior: 24 créditos. Total: 48 créditos» must read 48, never 24).
  const amounts: number[] = [];
  for (const m of s.matchAll(/\b(\d+(?:[.,]\d+)?)\s*(?:cr[eé]ditos?|credits?|cr)\b/gi)) {
    const val = Number(m[1].replace(',', '.'));
    if (Number.isFinite(val) && val >= 0) amounts.push(val);
  }
  if (amounts.length === 0) return null;
  const credits = Math.max(...amounts);
  const countMatch =
    s.match(/\b(?:generate|create|make|render|produce|upscale)\s+(\d+)\s+(?:videos?|clips?|images?|frames?|items?|outputs?|results?)\b/i) ||
    s.match(/\b(\d+)\s+(?:videos?|clips?|images?|frames?|outputs?)\b/i);
  const count = countMatch ? Number(countMatch[1]) : null;
  const validCount = count && Number.isFinite(count) && count > 0 ? count : null;
  return {
    credits,
    count: validCount,
    perItem: validCount ? credits / validCount : null,
  };
}

export interface FlowOrderCreditBudget {
  expectedFree: boolean;
  expectedCount: number | null;
  maxCreditsPerItem: number;
  maxTotalCredits?: number;
}

/** Infers the expected credit budget from a Flow Agent prompt (0 cr for Nano Banana 3 / Lower Priority, <= 24 cr/video for Omni). */
export function parseFlowExpectedOrderBudget(
  promptText: string,
  maxOmniCreditsPerVideo = FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO
): FlowOrderCreditBudget {
  const s = String(promptText || '');
  const usesOmni = /\bomni\s+1\.\d+\s+flash\b/i.test(s);
  const saysFree = /\b0\s+credits?\b/i.test(s) || /\blimited\s+free\b/i.test(s) || /\blite\s*\[?lower\s+priority\]?/i.test(s);
  const allMatch = s.match(/\bgenerate\s+ALL\s+(\d+)\b/i) || s.match(/\bregenerate\s+ALL\s+(\d+)\b/i);
  const explicitCount = allMatch ? Number(allMatch[1]) : null;
  const expectedCount = explicitCount && Number.isFinite(explicitCount) && explicitCount > 0 ? explicitCount : null;
  if (saysFree && !usesOmni) {
    return {
      expectedFree: true,
      expectedCount,
      maxCreditsPerItem: 0,
      maxTotalCredits: 0,
    };
  }
  const perItem = Math.max(0, Number(maxOmniCreditsPerVideo) || 0);
  return {
    expectedFree: false,
    expectedCount,
    maxCreditsPerItem: perItem,
    ...(expectedCount ? { maxTotalCredits: expectedCount * perItem } : {}),
  };
}

/** Checks whether Flow's credit prompt stays within the expected credit budget before approving. */
export function checkFlowCreditsBudget(
  cardText: string,
  budget: { refuseCredits?: boolean; expectedFree?: boolean; maxTotalCredits?: number; maxCreditsPerItem?: number }
): { allowed: boolean; credits: number | null; count: number | null; reason?: string } {
  const parsed = parseFlowCreditsPrompt(cardText);
  if (budget.refuseCredits) {
    return {
      allowed: false,
      credits: parsed?.credits ?? null,
      count: parsed?.count ?? null,
      reason: 'Este paso no debe gastar créditos.',
    };
  }
  if (!parsed) {
    if (budget.expectedFree || budget.maxTotalCredits !== undefined || budget.maxCreditsPerItem !== undefined) {
      return {
        allowed: false,
        credits: null,
        count: null,
        reason: 'Flow mostró una confirmación sin un precio en créditos legible. Confirmar con el dueño antes de aprobar.',
      };
    }
    return { allowed: true, credits: null, count: null };
  }
  if (budget.expectedFree && parsed.credits > 0) {
    return {
      allowed: false,
      credits: parsed.credits,
      count: parsed.count,
      reason: `Flow pide ${parsed.credits} créditos en un paso que debería costar 0 créditos. Confirmar con el dueño antes de gastar.`,
    };
  }
  if (budget.maxTotalCredits !== undefined && parsed.credits > budget.maxTotalCredits) {
    return {
      allowed: false,
      credits: parsed.credits,
      count: parsed.count,
      reason: `Flow pide ${parsed.credits} créditos (el máximo esperado para este pedido es ${budget.maxTotalCredits} cr). Confirmar con el dueño antes de gastar.`,
    };
  }
  if (budget.maxCreditsPerItem !== undefined && parsed.count && parsed.credits > parsed.count * budget.maxCreditsPerItem) {
    const each = Math.round((parsed.credits / parsed.count) * 10) / 10;
    return {
      allowed: false,
      credits: parsed.credits,
      count: parsed.count,
      reason: `Flow pide ${parsed.credits} créditos por ${parsed.count} pieza(s) (${each} cr c/u; el máximo esperado es ${budget.maxCreditsPerItem} cr c/u). Confirmar con el dueño antes de gastar.`,
    };
  }
  return { allowed: true, credits: parsed.credits, count: parsed.count };
}

/** «Clip_41_…», «ClipB_41_…» (or C, D: the quarters of a full turn) → which scene, and which part of it, a name or a downloaded file belongs to, or ''. */
export function flowClipKeyOf(name: string): string {
  const m = String(name || '').trim().match(/^(clip[bcd]?)_0*(\d+)_/i);
  return m ? `${m[1].toLowerCase()}_${m[2]}` : '';
}

/** What a clip says when Flow's filter blocked all that is missing of an order, or perhaps only another part of it. */
export const FLOW_FILTER_NOTE = 'Flow bloqueó el resultado con su filtro: cambia alguna palabra del prompt.';
export const FLOW_FILTER_MAYBE_NOTE = 'Flow bloqueó con su filtro algo de ese pedido, quizá esto: si vuelve a faltar, cambia alguna palabra del prompt.';

/**
 * «A static locked-off tripod shot» puts a tripod of today in the scene (Etapa 6 saw it, 12/25/2026): the camera is asked to
 * stay still without naming what holds it. A tripod that is in the scene («a surveyor's level on a wooden tripod») stays.
 */
export function cameraWithoutTripod(text: string): string {
  const still = '(?:static|locked[- ]off|fixed|steady|stationary|still)';
  return String(text || '')
    .replace(new RegExp(`\\b(${still}[,\\s]+)tripod[-\\s]+(?=(?:shot|camera|view|framing|frame|take|angle)s?\\b)`, 'gi'), '$1')
    .replace(new RegExp(`\\b((?:shot|video|take|view) with (?:a|the) (?:(?:completely|perfectly) )?${still}(?:[,\\s]+${still})*[,\\s]+)tripod\\b`, 'gi'), '$1camera')
    .replace(/(^|[,.:;(]\s*|\b(?:an?|the|one|single|wide|medium|long|close-up|eye-level|low-angle|high-angle)\s+)tripod[-\s]+shot(s?)\b/gi, '$1locked-off shot$2');
}

/**
 * Flow's filter takes «dyke» for an insult: the same scene was blocked 3 times out of 3 with «on a straight dyke road» and
 * came out 2 out of 2 with «raised river road» (12/24/2026). Only what is sent to Flow changes, never the documentary's text.
 * The @names of its pictures stay as they are, and so does a surname («Colonel Dyke», «Lt. Dyke»): it is not a road.
 * Without a road, and without its water before it, it is only «raised»: the one of Lake Texcoco has no river.
 */
export function flowSafeWords(text: string): string {
  return cameraWithoutTripod(text).replace(
    /@[\p{L}\p{N}_-]+|\b(?:van[ -])?(d[yi]ke)(s?)\b(?:[ \u00a0-]+(roads?)\b)?/giu,
    (m: string, word: string, many: string, road: string | undefined, at: number, all: string) => {
      if (m[0] === '@') return m;
      // the beard: the same word, written together
      if (/^van/i.test(m)) return `${m[0]}andyke${m.slice(8)}`;
      const before = all.slice(0, at);
      // (the dot of «Lt.» does not end a sentence)
      const prev = before.match(/((?:\b(?:Mrs?|Ms|Dr|St|Lt|Sgt|Cpl|Capt|Col|Gen|Maj|Adm|Prof|Rev)\.)|[\p{L}'’]+)[ -]$/u)?.[1];
      // … nor that of one initial before a surname; but «… 1450 B.C. Dykes» and «… Moctezuma I. Dikes» are two sentences
      const initial = many ? '' : before.match(/(?<![\p{L}\p{N}_.])(\p{Lu}\.)[ -]$/u)?.[1];
      const last = prev || initial || '';
      const water = /^(?:river|sea|canal|lake|coastal|harbou?r)$/i.test(last);
      // a capital after another one is a name; the one of a place says what it is («Offa's Dyke»)
      if (/^D[a-z]/.test(word) && /^\p{Lu}/u.test(last) && !/^(?:the|an?)$/i.test(last) && !road && !water) return /['’]s$/.test(last) ? `Embankment${many}` : m;
      // («a raised dyke» is not «a raised raised embankment»)
      const words = water ? `embankment${many}${road ? ` ${road}` : ''}` : road ? `raised river ${road.toLowerCase()}` : /^raised$/i.test(last) ? `embankment${many}` : `raised embankment${many}`;
      return /^D/.test(word) && /(?:^|[.!?:\n]|[("“]) *$/.test(before) ? words[0].toUpperCase() + words.slice(1) : words;
    }
  );
}

/**
 * A name of All media as the page's code compares it: «Clip_01_…» is «clip_1_…». A picture that has versions (one asked for
 * as an «edited copy» of another) is called «NAME, 3 versions» in its label and «V3⏎NAME» in its text: it is NAME all the same
 * (12/24/2026: one of those was waited for six minutes and asked for again).
 */
const mediaKey = (name: string) =>
  String(name || '').trim().replace(/^V\d+\s+/, '').replace(/,\s*\d+ versions?$/i, '').replace(/^(Inicial|Final|Perfil|PerfilB|Broll|Clip|ClipB|ClipC|ClipD|PlacaA|PlacaB)_0*(\d+)_/i, '$1_$2_').toLowerCase();

/** The new things of a project come at the top of All media. Down to here (px) a blocked result may be one of the last order … */
const NEWEST_PX = 22_000;
/** … and down to here one of before can be, that moves up when what was above it is deleted. */
const NEWEST_BEFORE_PX = 30_000;

/**
 * For the page: whether a tile is a take that was already there when its name was asked for again (FlowCdpDriver.oldTakes).
 * Its thumbnail has another address each time it is looked at, and always the same bytes; while the pointer is on the tile
 * there is a <video> in its place. What cannot be read is never called old.
 */
const takesInPage = (old: Record<string, string[]>) => `
      const oldTakes = ${JSON.stringify(old)};
      const tileOf = (b) => b.closest?.('flow-grid-tile-container');
      const thumbOf = (b) => {
        const tile = tileOf(b);
        let node = tile || b.parentElement;
        for (let i = 0; i < 5 && node; i++) {
          const img = node.querySelector('img');
          if (img) return img.src || '';
          // (out of its own tile there are only the pictures of others)
          if (tile || node.querySelector('video')) return '';
          node = node.parentElement;
        }
        return '';
      };
      // a slow network must not eat up the time of the sweep that is asking
      let readingFor = 0;
      const read = {};
      const printOf = async (b, tries) => {
        for (let t = 0; t < tries && readingFor < 25000; t++) {
          const began = Date.now();
          const before = readingFor;
          if (t) await new Promise(r => setTimeout(r, 600));
          const src = thumbOf(b);
          if (src && read[src]) return read[src];
          try {
            const r = src && await fetch(src, { signal: AbortSignal.timeout(8000) });
            if (r && r.ok) {
              const h = await crypto.subtle.digest('SHA-1', await r.arrayBuffer());
              return read[src] = Array.from(new Uint8Array(h)).slice(0, 6).map(x => x.toString(16).padStart(2, '0')).join('');
            }
          } catch {} finally {
            // (several are read at once)
            readingFor = Math.max(readingFor, before + Date.now() - began);
          }
        }
        return '';
      };
      const isOld = async (b, name, tries) => Boolean(oldTakes[name]) && oldTakes[name].includes(await printOf(b, tries));
      const firstNew = async (tiles, name, tries) => {
        for (const b of tiles) if (!(await isOld(b, name, tries))) return b;
        return undefined;
      };`;

/** High-level Google Flow browser driver operating strictly via CDP (no extension scripts on flow.google.com). */
/**
 * Completes a stuck `<flow-loading-page class="loading-page-fade-out">` overlay ONLY when the tab is
 * occluded (`document.visibilityState === 'hidden'`), where Chrome pauses CSS fade-out animations at
 * `opacity: 1; pointer-events: auto`.
 * Skeptic 0102-052105 hardened:
 *  - NEVER touches a visible tab (`document.visibilityState !== 'hidden'`).
 *  - NEVER touches `<flow-loading-page>` without `.loading-page-fade-out`.
 *  - Finishes ONLY fade-out animations + dispatches `animationend` so Angular removes it cleanly
 *    (never mutates inline `style.opacity` / `style.pointerEvents` permanently).
 *  - Called ONLY BEFORE locating buttons/coordinates (never inside `nativeClickPoint`).
 */
export function buildClearStuckFlowLoadingOverlayScript(): string {
  return `(() => {
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      return { found: 0, cleared: 0, skippedVisible: true };
    }
    const nodes = Array.from(document.querySelectorAll('flow-loading-page'));
    let found = 0;
    let cleared = 0;
    for (const el of nodes) {
      if (!el || !el.isConnected) continue;
      if (!el.classList || !el.classList.contains('loading-page-fade-out')) continue;
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!r || r.width < 200 || r.height < 200) continue;
      if (cs && cs.pointerEvents === 'none' && parseFloat(cs.opacity || '0') <= 0) continue;
      const animName = cs && cs.animationName && cs.animationName !== 'none' ? cs.animationName : '';
      if (!/fade-out/i.test(animName)) continue;
      found += 1;
      let finishedFade = false;
      try {
        if (typeof el.getAnimations === 'function') {
          for (const anim of el.getAnimations()) {
            const name = String(anim.animationName || anim.id || '');
            if (!name || /fade-out/i.test(name)) {
              try {
                anim.finish();
                finishedFade = true;
              } catch {}
            }
          }
        }
      } catch {}
      try {
        if (el.isConnected && el.classList.contains('loading-page-fade-out') && typeof AnimationEvent === 'function' && typeof el.dispatchEvent === 'function') {
          el.dispatchEvent(new AnimationEvent('animationend', { animationName: animName, bubbles: true }));
          finishedFade = true;
        }
      } catch {}
      if (finishedFade) cleared += 1;
    }
    return { found, cleared, skippedVisible: false };
  })()`;
}

export class FlowCdpDriver {
  private cdp: CdpConnection;
  private sessionId = '';
  private targetId = '';
  /** Chrome was opened for this very order: its page is still loading */
  private justOpened: boolean;
  /** while true, a question about spending credits is turned down instead of approved (steps that must cost nothing) */
  refuseCredits = false;
  /** Flow asked to spend credits while they were refused */
  creditsRefused = false;
  /** … and its question is still there: nothing that says no was found, and the next order would find it open */
  creditsQuestionOpen = false;
  /**
   * while true, a question about credits is approved for that time only. «Always approve in project» would leave Flow
   * without asking again, and a later step of the same production must be able to say no (12/24/2026)
   */
  approveOnce = false;
  /** Maximum expected credits per video on Omni 1.2 Flash before halting to ask the owner. */
  maxCreditsPerItem = FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO;
  /** Non-empty when Flow asked for more credits than expected and the prompt was declined to ask the owner. */
  creditsExceededReason = '';
  /** Credit budget inferred for the order currently being sent/waited on. */
  activeOrderBudget?: FlowOrderCreditBudget;
  /** Avoid spamming logs if Flow changes its UI and the Deep Thinking control is absent. */
  private deepThinkingMissingLogged = false;
  /** Optional logger override (defaults to flowChromeLog, useful in unit tests). */
  logLine: (line: string) => void = flowChromeLog;
  /** the question an earlier run may have left open has been looked for */
  private oldQuestionAnswered = false;
  /**
   * What there was in Flow under each name when it was asked for again: the prints of its thumbnails. From then on a tile with
   * one of them is the take of before, and not what was asked for (12/24/2026: Flow's filter blocked a new Clip_1, and the old
   * one of another trial came down four times as four new takes). Another run remembers nothing: what it finds is good.
   */
  private oldTakes?: Map<string, Set<string>>;
  /** results blocked by Flow's filter near the top of All media: in the last look that went far enough, and at the last order */
  private blockedSeen?: number;
  private blockedBefore?: number;

  private constructor(cdp: CdpConnection, justOpened = false) {
    this.cdp = cdp;
    this.justOpened = justOpened;
  }

  /** `keepBehind`: if Chrome has to be opened, its window does not stay in front of what the owner had there. */
  static async open(dataDir?: string, opts: { keepBehind?: boolean } = {}): Promise<FlowCdpDriver> {
    flowChromeLastUse = Date.now();
    if (flowChromeClosing) await flowChromeClosing;
    let ep = await resolveFlowCdpEndpoint(dataDir);
    // If the dedicated Flow Chrome profile was already initialized by the user (signed in once)
    // and is not currently running on port 9223, auto-launch it so iPhone runs stay 100% unattended!
    if (ep.source !== 'dedicated-flow-profile' && ep.source !== 'env' && ep.source !== 'config' && isFlowDedicatedProfileInitialized()) {
      const launched = await launchDedicatedFlowChrome('https://flow.google.com/', { keepBehind: opts.keepBehind !== false });
      if (!launched.ok) throw new Error(launched.error || DEFAULT_CDP_HINT);
      ep = await resolveFlowCdpEndpoint(dataDir);
    }
    // opened a moment ago, by this order or by the button on the page: its tab may still be on its way
    const justOpened = Date.now() - flowChromeOpenedAt < 90_000;
    if (!ep.ok || !ep.browserWsUrl) {
      throw new Error(ep.hint || DEFAULT_CDP_HINT);
    }
    if (sharedFlowCdp && sharedFlowCdp.wsUrl === ep.browserWsUrl && sharedFlowCdp.conn.isOpen()) {
      return new FlowCdpDriver(sharedFlowCdp.conn, justOpened);
    }
    const cdp = await CdpConnection.connect(ep.browserWsUrl, 60000);
    sharedFlowCdp = { wsUrl: ep.browserWsUrl, conn: cdp };
    return new FlowCdpDriver(cdp, justOpened);
  }

  close(forceSocketClose = false) {
    flowChromeLastUse = Date.now();
    if (this.sessionId && this.cdp.isOpen()) {
      const sid = this.sessionId;
      this.sessionId = '';
      void this.cdp.send('Target.detachFromTarget', { sessionId: sid }).catch(() => {});
    }
    if (forceSocketClose) {
      if (sharedFlowCdp?.conn === this.cdp) sharedFlowCdp = null;
      this.cdp.close();
    }
  }

  private async runActiveOp<T>(fn: () => Promise<T>): Promise<T> {
    activeFlowDriverOps++;
    touchFlowChromeActivity();
    try {
      return await fn();
    } finally {
      activeFlowDriverOps = Math.max(0, activeFlowDriverOps - 1);
      touchFlowChromeActivity();
    }
  }

  private async sleep(ms: number) {
    touchFlowChromeActivity();
    await new Promise((r) => setTimeout(r, ms));
    touchFlowChromeActivity();
  }

  /** Attaches to an existing Flow tab for this project (if open) or opens a background tab without stealing focus. */
  async attachToFlowTab(preferredUrl?: string): Promise<{ targetId: string; url: string }> {
    const listPages = async () => {
      const res = await this.cdp.send<{ targetInfos: Array<{ targetId: string; type: string; url: string; title: string }> }>(
        'Target.getTargets'
      );
      return (res?.targetInfos || []).filter((t) => t.type === 'page');
    };
    let pages = await listPages();
    // Chrome just opened: its own Flow tab, the one in front, is on its way. Another one would work hidden behind it.
    for (let i = 0; this.justOpened && i < 40; i++) {
      if (pages.some((t) => /^https:\/\/(flow|accounts)\.google\.com\//i.test(t.url))) break;
      await this.sleep(500);
      pages = await listPages();
    }
    const cleanPreferred = String(preferredUrl || '').trim();
    let match = cleanPreferred
      ? pages.find((t) => t.url.startsWith(cleanPreferred.split('/chat/')[0]))
      : undefined;
    if (!match) {
      match = pages.find((t) => /^https:\/\/flow\.google\.com\//i.test(t.url));
    }
    // just opened and sent to sign in: that is the tab to look at, and what it asks for is said
    if (!match && this.justOpened) {
      match = pages.find((t) => /^https:\/\/accounts\.google\.com\//i.test(t.url));
    }
    if (!match) {
      const created = await this.cdp.send<{ targetId: string }>('Target.createTarget', {
        url: cleanPreferred || 'https://labs.google/fx/tools/flow',
        background: true,
      });
      this.targetId = created.targetId;
    } else {
      this.targetId = match.targetId;
    }
    const attached = await this.cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId: this.targetId,
      flatten: true,
    });
    this.sessionId = attached.sessionId;
    await this.cdp.send('Page.enable', {}, this.sessionId);
    await this.cdp.send('Runtime.enable', {}, this.sessionId);
    await this.installMuteGuard();

    // Wait briefly for initial redirect labs.google -> flow.google.com
    for (let i = 0; i < 20; i++) {
      const cur = await this.evalJson<string>(`(() => location.href)()`);
      if (cur && (/^https:\/\/flow\.google\.com\//i.test(cur) || /accounts\.google\.com/i.test(cur))) {
        if (this.justOpened) await this.waitForFlowPage();
        await this.ensureMuted();
        return { targetId: this.targetId, url: cur };
      }
      await this.sleep(500);
    }
    await this.ensureMuted();
    const finalUrl = (await this.evalJson<string>(`(() => location.href)()`)) || '';
    return { targetId: this.targetId, url: finalUrl };
  }

  /** Chrome just opened: waits until Flow is really on the page (or asks to sign in), for a minute at most. */
  private async waitForFlowPage(timeoutMs = 60_000): Promise<void> {
    this.justOpened = false;
    const until = Date.now() + timeoutMs;
    let steady = 0;
    while (Date.now() < until) {
      const at = await this.evalJson<{ url: string; whole: boolean; buttons: number }>(
        `(() => ({ url: location.href, whole: document.readyState === 'complete', buttons: document.querySelectorAll('button').length }))()`,
        8000
      ).catch(() => null);
      if (at && /accounts\.google\.com/i.test(at.url)) return;
      steady = at?.whole && at.buttons > 0 ? steady + 1 : 0;
      if (steady >= 3) {
        await this.clearStuckLoadingOverlay();
        return;
      }
      await this.sleep(700);
    }
    await this.clearStuckLoadingOverlay();
  }

  /** Finishes a frozen `flow-loading-page.loading-page-fade-out` overlay on occluded/hidden Flow tabs. */
  async clearStuckLoadingOverlay(): Promise<number> {
    try {
      const res = await this.evalJson<{ found?: number; cleared?: number }>(
        buildClearStuckFlowLoadingOverlayScript(),
        5000
      );
      const cleared = Number(res?.cleared || 0);
      if (cleared > 0) await this.sleep(80);
      return cleared;
    } catch {
      return 0;
    }
  }

  /** Registers the mute guard for future navigations and applies it immediately so Flow stays 100% silent on macOS. */
  async installMuteGuard(): Promise<void> {
    try {
      await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: FLOW_MUTE_GUARD_JS }, this.sessionId);
    } catch {}
    await this.ensureMuted();
  }

  async ensureMuted(): Promise<void> {
    try {
      await this.evalJson(FLOW_MUTE_GUARD_JS, 5000);
    } catch {}
  }

  /** Moves pointer to (x, y) via CDP to trigger tile hover menus without clicking or stealing OS focus. */
  async nativeHoverPoint(x: number, y: number): Promise<void> {
    await this.ensureMuted();
    await this.cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 },
      this.sessionId
    );
  }

  async evalJson<T = any>(expression: string, timeoutMs = 30000): Promise<T> {
    const r = await this.cdp.send<any>(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      this.sessionId,
      timeoutMs
    );
    if (r?.exceptionDetails) {
      const msg = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'JS exception in Flow tab';
      throw new Error(msg);
    }
    return r?.result?.value as T;
  }

  /**
   * Runs a sweep of «All media» so that it also works with the Flow tab in the background.
   *
   * 12/23/2026: runs of «No se encontró el clip en All media» for clips that were there. Another tab of that window
   * was in front, so Flow's tab was hidden (`visibilityState`), got no animation frames, and its virtualised list did
   * not repaint when the sweep moved the scroll: the tiles further down never came. Asking Chrome for a screenshot
   * forces a frame; a 10×10 px one every ~120 ms while the sweep runs (the screenshot was tried by hand on the live
   * tab that day and the list repainted; this loop has not met a real hidden tab yet).
   * With the tab visible nothing is added: the sweep runs exactly as before.
   */
  private async withFramePump<T>(work: () => Promise<T>): Promise<T> {
    let hidden = false;
    try {
      hidden = Boolean(await this.evalJson<boolean>(`(() => document.visibilityState !== 'visible')()`, 5000));
    } catch {}
    if (!hidden) return work();
    let done = false;
    const pump = (async () => {
      while (!done) {
        try {
          await this.cdp.send(
            'Page.captureScreenshot',
            { format: 'jpeg', quality: 20, clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 } },
            this.sessionId,
            1000
          );
        } catch {}
        if (!done) await this.sleep(120);
      }
    })();
    pump.catch(() => {});
    try {
      return await work();
    } finally {
      // not waited for: the last screenshot ends on its own within a second and the loop with it
      done = true;
    }
  }

  /** Dispatches a real trusted pointer click via CDP Input.dispatchMouseEvent at (x, y). */
  async nativeClickPoint(x: number, y: number): Promise<void> {
    await this.cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 },
      this.sessionId
    );
    await this.sleep(40);
    await this.cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
      this.sessionId
    );
    await this.sleep(45);
    await this.cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
      this.sessionId
    );
  }

  /** Read-only check for login screens, CAPTCHAs, or anti-bot gates. NEVER bypasses or clicks challenges. */
  async checkGateOrLogin(): Promise<FlowGateStatus> {
    return this.evalJson<FlowGateStatus>(`(() => {
      const url = String(location.href || '');
      if (/accounts\\.google\\.com|ServiceLogin|signin/i.test(url)) {
        return { blocked: true, reason: 'Google Flow pide iniciar sesión en Chrome.' };
      }
      const isVisibleBox = (el, minW, minH) => {
        if (!el) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
        const r = el.getBoundingClientRect();
        return r.width >= minW && r.height >= minH && r.bottom > 0 && r.right > 0;
      };
      // Google Flow always mounts a hidden reCAPTCHA Enterprise v3 /anchor telemetry iframe (visibility: hidden).
      // Only flag an actual interactive challenge frame (bframe, turnstile, hcaptcha, or visible widget).
      const challengeFrames = Array.from(
        document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="turnstile"], iframe[src*="hcaptcha"]')
      ).filter((f) => {
        const src = String(f.getAttribute('src') || '');
        if (/recaptcha\\/(?:enterprise|api2)\\/anchor/i.test(src)) return false;
        return isVisibleBox(f, 80, 80);
      });
      const visibleWidget = Array.from(document.querySelectorAll('.g-recaptcha, [data-sitekey]')).some(
        (el) => !el.closest('.grecaptcha-badge') && isVisibleBox(el, 100, 50)
      );
      if (challengeFrames.length > 0 || visibleWidget) {
        return { blocked: true, reason: 'Google Flow mostró una verificación anti-bot / CAPTCHA. Complétala manualmente en Chrome.' };
      }
      const txt = (document.body?.innerText || '').slice(0, 1500);
      if (/verify you are human|unusual traffic|i'm not a robot|sign in to continue/i.test(txt)) {
        return { blocked: true, reason: 'Google Flow mostró un aviso de verificación o inicio de sesión en Chrome.' };
      }
      return { blocked: false, reason: '' };
    })()`);
  }

  async dismissWelcomePopups(): Promise<void> {
    await this.evalJson(`(() => {
      for (const label of [/^Get started$/i, /^Skip$/i]) {
        const b = Array.from(document.querySelectorAll('button')).find(x => label.test((x.innerText || '').trim()));
        if (b) b.click();
      }
    })()`);
  }

  /** Opens an existing Flow project matching `projectTitle` (or `savedProjectUrl`) or creates & renames a new one. */
  async ensureProject(
    projectTitle: string,
    aspectRatio: '16:9' | '9:16',
    savedProjectUrl?: string
  ): Promise<{ projectUrl: string; chatUrl: string; blocked?: FlowGateStatus }> {
    const gate0 = await this.checkGateOrLogin();
    if (gate0.blocked) return { projectUrl: '', chatUrl: '', blocked: gate0 };

    const cleanTitle = String(projectTitle || '').trim();
    const cleanSaved = String(savedProjectUrl || '').trim();

    if (cleanSaved && /^https:\/\/flow\.google\.com\/project\/[a-z0-9-]+/i.test(cleanSaved)) {
      const curUrl = await this.evalJson<string>(`(() => location.href)()`);
      if (!curUrl.startsWith(cleanSaved.split('/chat/')[0])) {
        await this.cdp.send('Page.navigate', { url: cleanSaved }, this.sessionId);
        await this.sleep(2500);
      }
      const gate1 = await this.checkGateOrLogin();
      if (gate1.blocked) return { projectUrl: '', chatUrl: '', blocked: gate1 };
      await this.dismissWelcomePopups();
      const info = await this.ensureChatOpen();
      await this.ensureDeepThinkingOn();
      return { projectUrl: info.projectUrl, chatUrl: info.chatUrl };
    }

    // Check if we're already inside the project with this exact title
    const curTitleMatch = await this.evalJson<{ matched: boolean; url: string }>(`(() => {
      const inp = document.querySelector('input[aria-label="Editable text"]');
      const val = String(inp?.value || '').trim();
      const target = ${JSON.stringify(cleanTitle)};
      const matched = Boolean(target && val.toLowerCase() === target.toLowerCase() && /\\/project\\/[a-z0-9-]+/i.test(location.href));
      return { matched, url: location.href };
    })()`);
    if (curTitleMatch?.matched) {
      await this.dismissWelcomePopups();
      const info = await this.ensureChatOpen();
      await this.ensureDeepThinkingOn();
      return { projectUrl: info.projectUrl, chatUrl: info.chatUrl };
    }

    // Navigate to Flow home -> Projects tab -> look for existing project by title, else create new project
    await this.cdp.send('Page.navigate', { url: 'https://flow.google.com/' }, this.sessionId);
    await this.sleep(2500);
    const gateHome = await this.checkGateOrLogin();
    if (gateHome.blocked) return { projectUrl: '', chatUrl: '', blocked: gateHome };

    await this.evalJson(`(async () => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => /Projects/i.test(b.innerText || ''));
      if (btn) btn.click();
    })()`);
    await this.sleep(1500);

    const existingHref = await this.evalJson<string>(`(() => {
      const target = ${JSON.stringify(cleanTitle.toLowerCase())};
      if (!target) return '';
      const links = Array.from(document.querySelectorAll('a[href*="/project/"]'));
      for (const a of links) {
        const containerText = String(a.closest('div, li, article')?.innerText || a.innerText || '').toLowerCase();
        if (containerText.includes(target)) return a.href || a.getAttribute('href') || '';
      }
      return '';
    })()`);

    if (existingHref) {
      const fullUrl = existingHref.startsWith('http') ? existingHref : `https://flow.google.com${existingHref}`;
      await this.cdp.send('Page.navigate', { url: fullUrl }, this.sessionId);
      await this.sleep(2500);
      await this.dismissWelcomePopups();
      const info = await this.ensureChatOpen();
      await this.ensureDeepThinkingOn();
      return { projectUrl: info.projectUrl, chatUrl: info.chatUrl };
    }

    // Create a brand new project
    await this.evalJson(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => /New project/i.test(b.innerText || ''));
      if (btn) btn.click();
    })()`);
    await this.sleep(2500);
    await this.dismissWelcomePopups();

    // Rename project to exact documentary title
    if (cleanTitle) {
      await this.evalJson(`(() => {
        const inp = document.querySelector('input[aria-label="Editable text"]');
        if (!inp) return false;
        inp.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(inp, ${JSON.stringify(cleanTitle)});
        else inp.value = ${JSON.stringify(cleanTitle)};
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        inp.blur();
        return true;
      })()`);
      await this.sleep(400);
    }

    // Select aspect ratio in Settings trigger
    await this.evalJson(`(async () => {
      const stBtn = document.querySelector('button[aria-label="Settings trigger"]');
      if (stBtn) {
        stBtn.click();
        await new Promise(r => setTimeout(r, 350));
        const opt = Array.from(document.querySelectorAll('button, [role="menuitem"], [role="option"]'))
          .find(e => (e.innerText || '').includes(${JSON.stringify(aspectRatio)}));
        if (opt) opt.click();
        await new Promise(r => setTimeout(r, 200));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      }
    })()`);
    await this.sleep(400);
    await this.ensureDeepThinkingOn();

    const urlNow = await this.evalJson<string>(`(() => location.href)()`);
    const projMatch = urlNow.match(/^(https:\/\/flow\.google\.com\/project\/[a-z0-9-]+)/i);
    return {
      projectUrl: projMatch ? projMatch[1] : urlNow,
      chatUrl: urlNow,
    };
  }

  /** Ensures the Flow Agent chat textbox is open and ready (either full chat or project chat panel). */
  async ensureChatOpen(): Promise<{ projectUrl: string; chatUrl: string }> {
    const hasBox = () => this.evalJson<boolean>(`(() => Boolean(document.querySelector('[role="textbox"][contenteditable="true"]')))()`);
    // A project still loading (a Chrome just opened, many pictures) has neither the box nor the link to the chat yet:
    // it is waited for, half a minute at most, instead of giving the order up.
    for (let i = 0; i < 20 && !(await hasBox()); i++) {
      // once in a chat, no other one is opened: its box is on the way
      await this.evalJson(`(() => {
        if (${i} > 0 && location.href.includes('/chat/')) return;
        const a = Array.from(document.querySelectorAll('a')).find(x => (x.getAttribute('href') || '').includes('/chat/'));
        if (a) a.click();
      })()`);
      await this.sleep(1500);
    }
    const urlNow = await this.evalJson<string>(`(() => location.href)()`);
    const projMatch = urlNow.match(/^(https:\/\/flow\.google\.com\/project\/[a-z0-9-]+)/i);
    return { projectUrl: projMatch ? projMatch[1] : urlNow, chatUrl: urlNow };
  }

  /**
   * Permanent rule (12/26/2026): keep «Deep Thinking» ON in Google Flow for all images and videos.
   * Defensive by design: if Flow changes its UI and the control is missing or unreadable, logs once and continues
   * without ever stopping production.
   */
  async ensureDeepThinkingOn(): Promise<FlowDeepThinkingCheck> {
    const noteMissing = (note: string): FlowDeepThinkingCheck => {
      if (!this.deepThinkingMissingLogged) {
        this.deepThinkingMissingLogged = true;
        (this.logLine || flowChromeLog)(`ℹ️ ${note}`);
      }
      return { status: 'not_found', note };
    };
    const findTrigger = () =>
      this.evalJson<{ found: boolean; text: string; x?: number; y?: number }>(`(() => {
        try {
          const btns = Array.from(document.querySelectorAll('button') || []);
          const visible = (b) => {
            if (!b || typeof b.getBoundingClientRect !== 'function') return false;
            const r = b.getBoundingClientRect();
            return r && r.width > 10 && r.height > 10;
          };
          const textOf = (b) => String((b && (b.innerText || b.textContent || b.getAttribute?.('aria-label'))) || '').replace(/\\s+/g, ' ').trim();
          const isDirectModelSettings = (b) => /^settings trigger$/i.test(String(b.getAttribute?.('aria-label') || '').trim());
          const directSettingsVisible = btns.some((b) => visible(b) && isDirectModelSettings(b));
          const explicitModeHit = btns.find((b) => visible(b) && !isDirectModelSettings(b) && /(?:deep\\s+thinking|standard)/i.test(textOf(b)));
          // In Direct mode (Settings trigger visible), never click unrelated settings_2 icon buttons —
          // only Chat/Agent mode exposes the Standard / Deep thinking toggle.
          const hit =
            explicitModeHit ||
            (!directSettingsVisible
              ? btns.find((b) => visible(b) && !isDirectModelSettings(b) && /settings_2/i.test(textOf(b)))
              : null);
          if (!hit) return { found: false, text: '' };
          const r = hit.getBoundingClientRect();
          return { found: true, text: textOf(hit), x: r.left + r.width / 2, y: r.top + r.height / 2 };
        } catch {
          return { found: false, text: '' };
        }
      })()`).catch(() => ({ found: false, text: '' }) as { found: boolean; text: string; x?: number; y?: number });

    try {
      const trigger = await findTrigger();
      if (!trigger?.found) {
        return noteMissing('No se encontró el control de Deep Thinking en Google Flow; se continúa la producción normalmente.');
      }
      this.deepThinkingMissingLogged = false;
      const state0 = classifyFlowDeepThinkingTrigger(trigger.text);
      if (state0 === 'on') return { status: 'already_on' };
      if (trigger.x === undefined || trigger.y === undefined) {
        return noteMissing('El control de Deep Thinking no tenía coordenadas visibles; se continúa la producción.');
      }

      // Open the mode/settings overlay menu (e.g. «Standard / settings_2») and select «Deep thinking»
      await this.nativeClickPoint(trigger.x, trigger.y);
      await this.sleep(450);

      const menuState = await this.evalJson<{
        found: boolean;
        alreadyChecked?: boolean;
        disabled?: boolean;
        x?: number;
        y?: number;
      }>(`(() => {
        try {
          const roots = Array.from(document.querySelectorAll('.cdk-overlay-pane, [role="menu"], [role="listbox"], [role="dialog"]') || []);
          const textOf = (el) => String((el && (el.innerText || el.textContent)) || '').replace(/\\s+/g, ' ').trim();
          for (const root of roots) {
            const rootTxt = textOf(root);
            if (!/deep\\s+thinking/i.test(rootTxt)) continue;
            const candidates = Array.from(
              root.querySelectorAll('button, [role="menuitemradio"], [role="menuitem"], [role="radio"], [role="option"], mat-radio-button, label, div') || []
            ).filter((el) => {
              if (!el || typeof el.getBoundingClientRect !== 'function') return false;
              const r = el.getBoundingClientRect();
              if (!r || r.width < 10 || r.height < 10) return false;
              const t = textOf(el);
              return /deep\\s+thinking/i.test(t) && !/standard/i.test(t);
            });
            // Prefer the innermost option element matching Deep thinking
            const leaf = candidates.sort((a, b) => textOf(a).length - textOf(b).length)[0];
            if (!leaf) continue;
            const leafTxt = textOf(leaf);
            const checked =
              /radio_button_checked/i.test(leafTxt) ||
              leaf.getAttribute?.('aria-checked') === 'true' ||
              /radio_button_checked\\s*deep\\s+thinking/i.test(rootTxt);
            const disabled =
              Boolean(leaf.disabled) ||
              leaf.getAttribute?.('aria-disabled') === 'true' ||
              /0%\\s*remaining/i.test(leafTxt);
            const r = leaf.getBoundingClientRect();
            return { found: true, alreadyChecked: checked, disabled, x: r.left + r.width / 2, y: r.top + r.height / 2 };
          }
          return { found: false };
        } catch {
          return { found: false };
        }
      })()`).catch(() => ({ found: false }) as { found: boolean; alreadyChecked?: boolean; disabled?: boolean; x?: number; y?: number });

      if (!menuState?.found) {
        await this.closeOverlays();
        return noteMissing('Se abrió el menú de ajustes de Flow pero no apareció la opción Deep Thinking; se continúa la producción.');
      }
      if (menuState.alreadyChecked) {
        await this.closeOverlays();
        return { status: 'already_on' };
      }
      if (menuState.disabled) {
        await this.closeOverlays();
        return noteMissing('La opción Deep Thinking de Flow aparece deshabilitada temporalmente (sin cuota); se continúa la producción.');
      }
      if (menuState.x !== undefined && menuState.y !== undefined) {
        await this.nativeClickPoint(menuState.x, menuState.y);
        await this.sleep(350);
      }
      await this.closeOverlays();
      await this.sleep(200);
      (this.logLine || flowChromeLog)('🧠 Deep Thinking activado en Google Flow.');
      return { status: 'enabled' };
    } catch (e: any) {
      await this.closeOverlays().catch(() => {});
      const note = `No se pudo comprobar Deep Thinking en Flow (${String(e?.message || e).slice(0, 100)}); se continúa la producción.`;
      (this.logLine || flowChromeLog)(`ℹ️ ${note}`);
      return { status: 'failed', note };
    }
  }

  /**
   * Switches Flow from Agent mode (/chat/...) back to Direct Prompting mode (project URL with `Settings trigger`),
   * selects image/video + aspect ratio, and tries `Lower Priority` first when requested.
   */
  async ensureDirectPromptMode(opts: {
    projectUrl?: string;
    mode: 'image' | 'video';
    preferLowerPriority?: boolean;
    aspectRatio?: '9:16' | '16:9';
  }): Promise<{ ok: boolean; directMode: boolean; lowerPrioritySelected: boolean; reason?: string }> {
    try {
      const currentUrl = await this.evalJson<string>(`(() => location.href)()`);
      const targetProjectUrl = String(opts.projectUrl || currentUrl || '').replace(/\/chat\/.*$/i, '').trim();
      const inAgentNow = await this.evalJson<boolean>(`(() => {
        const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const visible = (el) => {
          if (!el || !el.isConnected) return false;
          const cs = getComputedStyle(el);
          if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
          const r = el.getBoundingClientRect?.();
          return Boolean(r && r.width >= 4 && r.height >= 4);
        };
        const st = document.querySelector('button[aria-label="Settings trigger"]');
        const hasVisibleSettings = visible(st);
        const hasAgent = Array.from(document.querySelectorAll('button[aria-label]')).some((el) => visible(el) && /^agent settings\\b/i.test(clean(el.getAttribute('aria-label') || '')));
        return location.href.includes('/chat/') || (hasAgent && !hasVisibleSettings);
      })()`);
      if (inAgentNow && currentUrl !== targetProjectUrl && targetProjectUrl && /^https:\/\/flow\.google\.com\/project\//i.test(targetProjectUrl) && currentUrl.includes('/chat/')) {
        await this.cdp.send('Page.navigate', { url: targetProjectUrl }, this.sessionId);
        for (let i = 0; i < 15; i += 1) {
          await this.sleep(1000);
          const ready = await this.evalJson<boolean>(
            `(() => Boolean(document.querySelector('[role="textbox"][contenteditable="true"]')))()`
          );
          if (ready) break;
        }
      }
      // Live Flow 2026: new /project/<id> pages start in Agent chat with Settings trigger hidden (`display: none`).
      // Typing "/" in the textbox opens the "Direct generation · skips agent" menu (/image, /video, /animate).
      const slashCmd = opts.mode === 'image' ? '/image' : '/animate';
      await this.evalJson<boolean>(`(async () => {
        const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const visible = (el) => {
          if (!el || !el.isConnected) return false;
          const cs = getComputedStyle(el);
          if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
          const r = el.getBoundingClientRect?.();
          return Boolean(r && r.width >= 4 && r.height >= 4);
        };
        const stNow = document.querySelector('button[aria-label="Settings trigger"]');
        if (visible(stNow)) return true;
        const tb = document.querySelector('[role="textbox"][contenteditable="true"]');
        if (!tb || !visible(tb)) return false;
        tb.focus();
        document.execCommand('selectAll', false);
        document.execCommand('insertText', false, '/');
        for (let i = 0; i < 12; i += 1) {
          await new Promise(r => setTimeout(r, 150));
          const optsList = Array.from(document.querySelectorAll('button[role="option"], [role="menuitem"]')).filter(visible);
          const pick =
            optsList.find((b) => clean(b.innerText || '').toLowerCase().includes(${JSON.stringify(slashCmd)})) ||
            optsList.find((b) => clean(b.innerText || '').toLowerCase().includes(${JSON.stringify(opts.mode === 'image' ? '/image' : '/video')}));
          if (pick) {
            pick.click();
            for (let j = 0; j < 15; j += 1) {
              await new Promise(r => setTimeout(r, 200));
              if (visible(document.querySelector('button[aria-label="Settings trigger"]'))) return true;
            }
            return visible(document.querySelector('button[aria-label="Settings trigger"]'));
          }
        }
        return visible(document.querySelector('button[aria-label="Settings trigger"]'));
      })()`);
      const runConfigureAttempt = () => this.evalJson<{ hasSettings: boolean; modeConfirmed: boolean; framesConfirmed: boolean; x1Confirmed: boolean; lowerSelected: boolean; finalStTxt: string; composerHasStartFrameChip?: boolean; blockedByUnknownDialog?: boolean }>(`(async () => {
        const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const visible = (el) => {
          if (!el || !el.isConnected) return false;
          const cs = getComputedStyle(el);
          if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
          const r = el.getBoundingClientRect?.();
          return Boolean(r && r.width >= 4 && r.height >= 4);
        };
        const clickControl = (el) => {
          if (!el) return;
          try {
            const r = el.getBoundingClientRect?.();
            const cx = r ? Math.round(r.left + r.width / 2) : 0;
            const cy = r ? Math.round(r.top + r.height / 2) : 0;
            const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 };
            if (typeof PointerEvent === 'function') {
              el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
            }
            el.dispatchEvent(new MouseEvent('mousedown', opts));
            if (typeof PointerEvent === 'function') {
              el.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
            }
            el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
          } catch {}
          try { el.click(); } catch {}
        };
        const isForbiddenBtn = (el) => {
          const combined = clean((el.innerText || el.textContent || '') + ' ' + (el.getAttribute?.('aria-label') || ''));
          if (/\\b(?:generate|crear|start\\s+generation|arrow_forward|send|submit|download|delete|settings\\s+trigger)\\b/i.test(combined)) return true;
          const tag = String(el.tagName || '').toLowerCase();
          const attrType = String(el.getAttribute?.('type') || '').toLowerCase();
          const effType = String(el.type || attrType || '').toLowerCase();
          if (effType === 'submit' || effType === 'reset' || attrType === 'submit' || attrType === 'reset') return true;
          const role = String(el.getAttribute?.('role') || '').toLowerCase();
          const isRoleSel = role === 'tab' || role === 'radio' || role === 'option' || role === 'menuitemradio' || role === 'menuitem';
          const hasSelAttr =
            el.hasAttribute?.('aria-selected') ||
            el.hasAttribute?.('aria-checked') ||
            el.hasAttribute?.('aria-pressed') ||
            el.hasAttribute?.('data-state');
          if (!isRoleSel && !(tag === 'button' && effType === 'button' && hasSelAttr)) return true;
          return false;
        };
        const isSelected = (el) =>
          el.getAttribute?.('aria-selected') === 'true' ||
          el.getAttribute?.('aria-checked') === 'true' ||
          el.getAttribute?.('aria-pressed') === 'true' ||
          el.getAttribute?.('aria-current') === 'true' ||
          el.getAttribute?.('data-state') === 'active' ||
          el.getAttribute?.('data-state') === 'checked' ||
          el.getAttribute?.('data-state') === 'on' ||
          el.classList?.contains?.('mdc-tab--active') ||
          el.classList?.contains?.('mat-button-toggle-checked');
        const stBtn = document.querySelector('button[aria-label="Settings trigger"]');
        if (!stBtn || !visible(stBtn)) return { hasSettings: false, modeConfirmed: false, framesConfirmed: false, lowerSelected: false };
        const paneSelector = '.cdk-overlay-pane, [data-radix-popper-content-wrapper], [role="menu"], [role="listbox"], [role="dialog"]';
        const controlSelector = '[role="tab"], [role="radio"], [role="option"], [role="menuitemradio"], [role="menuitem"], button:not([type="submit"])[aria-selected], button:not([type="submit"])[aria-pressed], button:not([type="submit"])[aria-checked], button:not([type="submit"])[data-state]';
        const isSettingsModePane = (p) => {
          if (!visible(p)) return false;
          if (p.querySelector?.('button[aria-label="Select model family"]')) return true;
          const controls = Array.from(p.querySelectorAll(controlSelector)).filter(visible);
          return controls.some((r) => /\\b(?:image|imagen|video)\\b/i.test(clean(r.innerText || r.textContent || '')));
        };
        // Abort immediately if an unknown confirmation dialog ([role="dialog"] / [role="alertdialog"]) is visible (Skeptic R4 #1)
        const hasUnknownDialog = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).some(
          (d) => visible(d) && !isSettingsModePane(d)
        );
        if (hasUnknownDialog) {
          return { hasSettings: true, modeConfirmed: false, framesConfirmed: false, x1Confirmed: false, lowerSelected: false, finalStTxt: '', blockedByUnknownDialog: true };
        }
        // If Settings trigger panel is already open, NEVER click stBtn (clicking toggles it closed in Angular CDK!).
        const preTag = 'hm_pre_direct_' + Date.now();
        const alreadyOpenPane = Array.from(document.querySelectorAll(paneSelector)).find(isSettingsModePane);
        if (!alreadyOpenPane) {
          for (const pane of document.querySelectorAll(paneSelector)) {
            pane.setAttribute('data-hm-pre-direct', preTag);
          }
          clickControl(stBtn);
          for (let i = 0; i < 8; i += 1) {
            await new Promise(r => setTimeout(r, 150));
            const found = Array.from(document.querySelectorAll(paneSelector))
              .some((p) => p.getAttribute('data-hm-pre-direct') !== preTag && isSettingsModePane(p));
            if (found) break;
          }
        }
        const activePanes = () =>
          Array.from(document.querySelectorAll(paneSelector))
            .filter((p) => visible(p) && p.getAttribute('data-hm-pre-direct') !== preTag && isSettingsModePane(p));
        const panelItems = () => {
          const out = [];
          for (const p of activePanes()) {
            for (const el of p.querySelectorAll(controlSelector)) {
              if (visible(el) && !el.disabled && !isForbiddenBtn(el)) out.push(el);
            }
          }
          return out;
        };
        const allowedModeLabels = new Set(${JSON.stringify(
          opts.mode === 'image'
            ? [...ALLOWED_DIRECT_IMAGE_MODE_LABELS]
            : [...ALLOWED_DIRECT_VIDEO_MODE_LABELS]
        )});
        const stripIcon = (t) => clean(t).replace(/^(?:image|videocam|photo|photo_library|add_photo_alternate|image_search|collections|movie|movie_creation|smart_display|crop_free|crop_16_9|crop_9_16|crop_portrait|crop_landscape|aspect_ratio|chrome_extension|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)\\s+(?=\\S)/i, '').trim();
        const isTargetMode = (txt) => {
          const full = clean(txt).toLowerCase();
          const stripped = stripIcon(txt).toLowerCase();
          return allowedModeLabels.has(full) || allowedModeLabels.has(stripped);
        };
        let modeConfirmed = false;
        const modeEl = panelItems().find((e) => isTargetMode(clean(e.innerText || e.textContent || '')));
        if (modeEl) {
          if (!isSelected(modeEl)) {
            clickControl(modeEl);
            for (let w = 0; w < 6; w += 1) {
              await new Promise(r => setTimeout(r, 150));
              const re = panelItems().find((e) => isTargetMode(clean(e.innerText || e.textContent || '')));
              if ((re && isSelected(re)) || isSelected(modeEl)) break;
            }
          }
          const recheck = panelItems().find((e) => isTargetMode(clean(e.innerText || e.textContent || '')));
          modeConfirmed = Boolean((recheck && isSelected(recheck)) || isSelected(modeEl));
        }
        let framesConfirmed = ${opts.mode !== 'video'};
        if (${opts.mode === 'video'}) {
          // Skeptic #4: MUST confirm "Frames" (e.g. "crop_free Frames") is actually selected before allowing paid video!
          let framesEl = panelItems().find((e) => stripIcon(e.innerText || e.textContent || '').toLowerCase() === 'frames');
          if (!framesEl) {
            for (let w = 0; w < 4; w += 1) {
              await new Promise(r => setTimeout(r, 150));
              framesEl = panelItems().find((e) => stripIcon(e.innerText || e.textContent || '').toLowerCase() === 'frames');
              if (framesEl) break;
            }
          }
          if (framesEl) {
            if (!isSelected(framesEl)) {
              clickControl(framesEl);
              await new Promise(r => setTimeout(r, 250));
            }
            const recheckFrames = panelItems().find((e) => stripIcon(e.innerText || e.textContent || '').toLowerCase() === 'frames');
            framesConfirmed = Boolean((recheckFrames && isSelected(recheckFrames)) || isSelected(framesEl));
          }
        }
        if (${JSON.stringify(opts.aspectRatio || '')}) {
          const wantedAr = ${JSON.stringify(opts.aspectRatio || '')};
          const arEl = panelItems().find((e) => clean(e.innerText || '').includes(wantedAr));
          if (arEl) {
            if (!isSelected(arEl)) { clickControl(arEl); await new Promise(r => setTimeout(r, 200)); }
          } else {
            // Image mode uses a dropdown button[aria-label^="Aspect ratio:"]
            for (const p of activePanes()) {
              const arBtn = p.querySelector('button[aria-label^="Aspect ratio:"]');
              if (arBtn && visible(arBtn) && !clean(arBtn.getAttribute('aria-label') || '').includes(wantedAr)) {
                clickControl(arBtn);
                await new Promise(r => setTimeout(r, 250));
                const arOpt = Array.from(document.querySelectorAll('.cdk-overlay-pane [role="option"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button, [data-radix-popper-content-wrapper] [role="option"], [data-radix-popper-content-wrapper] [role="menuitem"]'))
                  .find((el) => visible(el) && clean(el.innerText || '').includes(wantedAr) && !isForbiddenBtn(el));
                if (arOpt) { clickControl(arOpt); await new Promise(r => setTimeout(r, 200)); }
                break;
              }
            }
          }
        }
        // Always enforce positive confirmation of single output (x1) in direct mode (Skeptic R4 #1)
        const countControls = panelItems().filter((e) => /^x\\s*[1-4]$/i.test(clean(e.innerText || e.textContent || '')));
        const x1El = countControls.find((e) => /^x\\s*1$/i.test(clean(e.innerText || e.textContent || '')));
        let x1Confirmed = false;
        if (x1El) {
          if (!isSelected(x1El)) {
            clickControl(x1El);
            await new Promise(r => setTimeout(r, 250));
          }
          const recheckX1 = panelItems().find((e) => /^x\\s*1$/i.test(clean(e.innerText || e.textContent || '')));
          x1Confirmed = Boolean((recheckX1 && isSelected(recheckX1)) || isSelected(x1El));
        } else if (countControls.length === 0) {
          // No count selector in panel: require explicit positive x1 label on Settings trigger
          const stTxt = clean(stBtn.innerText || stBtn.textContent || '');
          x1Confirmed = /\\bx\\s*1\\b/i.test(stTxt) && !/\\bx\\s*[2-9]\\b/i.test(stTxt);
        }
        let lowerSelected = false;
        if (${Boolean(opts.preferLowerPriority)}) {
          const lpEl = panelItems().find((e) => {
            const t = clean(e.innerText || e.textContent || '');
            return /lower\\s+priority/i.test(t) && !/\\bomni\\b/i.test(t);
          });
          if (lpEl) {
            clickControl(lpEl);
            lowerSelected = true;
            await new Promise(r => setTimeout(r, 250));
          } else {
            // Live Flow DOM: model selector is a button[aria-label="Select model family"] showing e.g. "Veo 3.1 - Fast arrow_drop_down"
            for (const p of activePanes()) {
              const modelBtn = p.querySelector('button[aria-label="Select model family"]');
              if (!modelBtn || !visible(modelBtn)) continue;
              if (/lower\\s+priority/i.test(clean(modelBtn.innerText || ''))) {
                lowerSelected = true;
                break;
              }
              clickControl(modelBtn);
              for (let m = 0; m < 8; m += 1) {
                await new Promise(r => setTimeout(r, 150));
                const menuOpts = Array.from(document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane [role="menuitemradio"], .flow-model-picker-panel button, [data-radix-popper-content-wrapper] [role="menuitem"], [data-radix-popper-content-wrapper] [role="option"], [role="menu"] [role="menuitem"], [role="listbox"] [role="option"]'))
                  .filter((el) => visible(el) && !el.disabled && !isForbiddenBtn(el));
                const lpOpt =
                  menuOpts.find((el) => /veo.*lite.*lower\\s+priority/i.test(clean(el.innerText || el.textContent || '')) && !/\\bomni\\b/i.test(clean(el.innerText || el.textContent || ''))) ||
                  menuOpts.find((el) => /lower\\s+priority/i.test(clean(el.innerText || el.textContent || '')) && !/\\bomni\\b/i.test(clean(el.innerText || el.textContent || '')));
                if (lpOpt) {
                  clickControl(lpOpt);
                  await new Promise(r => setTimeout(r, 250));
                  lowerSelected = /lower\\s+priority/i.test(clean(modelBtn.innerText || ''));
                  break;
                }
              }
              break;
            }
          }
        }
        // Cleanly close the Angular CDK overlay (backdrop click or toggle stBtn if still open)
        const backdrop = document.querySelector('.cdk-overlay-backdrop');
        if (backdrop && visible(backdrop)) backdrop.click();
        else if (activePanes().length > 0) stBtn.click();
        else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        await new Promise(r => setTimeout(r, 200));
        for (const pane of document.querySelectorAll('[data-hm-pre-direct]')) pane.removeAttribute('data-hm-pre-direct');
        // Final positive check on freshly queried visible Settings trigger after closing overlay: must never show x2..x9 and must carry recognizable target mode
        const freshStBtn = document.querySelector('button[aria-label="Settings trigger"]');
        const finalStTxt = freshStBtn && visible(freshStBtn) ? clean(freshStBtn.innerText || freshStBtn.textContent || '') : '';
        if (/\\bx\\s*[2-9]\\b/i.test(finalStTxt)) x1Confirmed = false;
        // Confirm Frames mode directly on the active composer ONLY (never climb past hidden textbox or shared Settings triggers!)
        const findComposerRoot = (anchor) => {
          let cur = anchor && anchor.parentElement;
          for (let d = 0; cur && d < 8; d += 1, cur = cur.parentElement) {
            const triggers = cur.querySelectorAll('button[aria-label="Settings trigger"]');
            if (triggers.length > 1) return null;
            const allBoxes = cur.querySelectorAll('[role="textbox"], [data-slate-editor="true"]');
            if (allBoxes.length > 1) return null;
            if (allBoxes.length === 1) {
              const boxVisible = visible(allBoxes[0]);
              return boxVisible ? cur : null;
            }
          }
          return null;
        };
        const composerRoot = freshStBtn ? findComposerRoot(freshStBtn) : null;
        const startChips = composerRoot
          ? Array.from(composerRoot.querySelectorAll('button[type="button"].empty-chip'))
              .filter((b) => visible(b) && !b.disabled && clean(b.innerText || '') === 'Start')
          : [];
        const composerHasStartFrameChip = Boolean(composerRoot && startChips.length === 1);
        return { hasSettings: true, modeConfirmed, framesConfirmed, x1Confirmed, lowerSelected, finalStTxt, composerHasStartFrameChip };
      })()`);
      const runNativeCdpConfigureAttempt = async (): Promise<{ hasSettings: boolean; modeConfirmed: boolean; framesConfirmed: boolean; x1Confirmed: boolean; lowerSelected: boolean; finalStTxt: string; composerHasStartFrameChip?: boolean; blockedByUnknownDialog?: boolean }> => {
        const sendEscape = async () => {
          await this.cdp
            .send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, this.sessionId)
            .catch(() => {});
          await this.cdp
            .send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, this.sessionId)
            .catch(() => {});
        };
        const allowedModeLabelsJson = JSON.stringify(
          opts.mode === 'image'
            ? [...ALLOWED_DIRECT_IMAGE_MODE_LABELS]
            : [...ALLOWED_DIRECT_VIDEO_MODE_LABELS]
        );
        const wantedArJson = JSON.stringify(opts.aspectRatio || '');
        const sharedHelpersJs = `
          const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
          const visible = (el) => {
            if (!el || !el.isConnected) return false;
            const cs = getComputedStyle(el);
            if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
            const r = el.getBoundingClientRect?.();
            return Boolean(r && r.width >= 4 && r.height >= 4);
          };
          const centerOf = (el) => {
            if (!el || !visible(el)) return null;
            const r = el.getBoundingClientRect();
            const x = Math.round(r.left + r.width / 2);
            const y = Math.round(r.top + r.height / 2);
            if (typeof document.elementFromPoint === 'function') {
              const hit = document.elementFromPoint(x, y);
              if (!hit || (hit !== el && !el.contains(hit))) return null;
            }
            return { x, y };
          };
          const isForbiddenBtn = (el) => {
            const combined = clean((el.innerText || el.textContent || '') + ' ' + (el.getAttribute?.('aria-label') || ''));
            if (/\\b(?:generate|crear|start\\s+generation|arrow_forward|send|submit|download|delete|settings\\s+trigger)\\b/i.test(combined)) return true;
            const tag = String(el.tagName || '').toLowerCase();
            const attrType = String(el.getAttribute?.('type') || '').toLowerCase();
            const effType = String(el.type || attrType || '').toLowerCase();
            if (effType === 'submit' || effType === 'reset' || attrType === 'submit' || attrType === 'reset') return true;
            const role = String(el.getAttribute?.('role') || '').toLowerCase();
            const isRoleSel = role === 'tab' || role === 'radio' || role === 'option' || role === 'menuitemradio' || role === 'menuitem';
            const hasSelAttr =
              el.hasAttribute?.('aria-selected') ||
              el.hasAttribute?.('aria-checked') ||
              el.hasAttribute?.('aria-pressed') ||
              el.hasAttribute?.('data-state');
            if (!isRoleSel && !(tag === 'button' && effType === 'button' && hasSelAttr)) return true;
            return false;
          };
          const isSelected = (el) =>
            el.getAttribute?.('aria-selected') === 'true' ||
            el.getAttribute?.('aria-checked') === 'true' ||
            el.getAttribute?.('aria-pressed') === 'true' ||
            el.getAttribute?.('aria-current') === 'true' ||
            el.getAttribute?.('data-state') === 'active' ||
            el.getAttribute?.('data-state') === 'checked' ||
            el.getAttribute?.('data-state') === 'on' ||
            el.classList?.contains?.('mdc-tab--active') ||
            el.classList?.contains?.('mat-button-toggle-checked');
          const paneSelector = '.cdk-overlay-pane, [data-radix-popper-content-wrapper], [role="menu"], [role="listbox"], [role="dialog"]';
          const controlSelector = '[role="tab"], [role="radio"], [role="option"], [role="menuitemradio"], [role="menuitem"], button:not([type="submit"])[aria-selected], button:not([type="submit"])[aria-pressed], button:not([type="submit"])[aria-checked], button:not([type="submit"])[data-state]';
          const isSettingsModePane = (p) => {
            if (!visible(p)) return false;
            if (p.querySelector?.('button[aria-label="Select model family"]')) return true;
            const controls = Array.from(p.querySelectorAll(controlSelector)).filter(visible);
            return controls.some((r) => /\\b(?:image|imagen|video)\\b/i.test(clean(r.innerText || r.textContent || '')));
          };
          const activePanes = () => Array.from(document.querySelectorAll(paneSelector)).filter(isSettingsModePane);
          const panelItems = () => {
            const out = [];
            for (const p of activePanes()) {
              for (const el of p.querySelectorAll(controlSelector)) {
                if (visible(el) && !el.disabled && !isForbiddenBtn(el)) out.push(el);
              }
            }
            return out;
          };
          const stripIcon = (t) => clean(t).replace(/^(?:image|videocam|photo|photo_library|add_photo_alternate|image_search|collections|movie|movie_creation|smart_display|crop_free|crop_16_9|crop_9_16|crop_portrait|crop_landscape|aspect_ratio|chrome_extension|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)\\s+(?=\\S)/i, '').trim();
        `;
        // 0) Scroll Settings trigger into view first; ONLY dismiss a CDK overlay backdrop if elementFromPoint proves it actually occludes Settings trigger and no unknown dialog is visible (Skeptic R1 #3, R2 #2, R3 #2)
        const preTrig = await this.evalJson<{ hasSettings: boolean; open: boolean; occludedByBackdrop: boolean; hasUnknownDialog?: boolean; pt?: { x: number; y: number } }>(`(() => {
          ${sharedHelpersJs}
          const stBtn = document.querySelector('button[aria-label="Settings trigger"]');
          if (!stBtn || !visible(stBtn)) return { hasSettings: false, open: false, occludedByBackdrop: false, hasUnknownDialog: false };
          try { stBtn.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
          const hasUnknownDialog = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).some(
            (d) => visible(d) && !isSettingsModePane(d)
          );
          if (hasUnknownDialog) return { hasSettings: true, open: false, occludedByBackdrop: false, hasUnknownDialog: true };
          const open = activePanes().length > 0;
          const pt = centerOf(stBtn);
          if (open || pt) return { hasSettings: true, open, occludedByBackdrop: false, hasUnknownDialog: false, pt: pt || undefined };
          const r = stBtn.getBoundingClientRect();
          const cx = Math.round(r.left + r.width / 2);
          const cy = Math.round(r.top + r.height / 2);
          const hit = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(cx, cy) : null;
          const occludedByBackdrop = Boolean(
            hit && typeof hit.matches === 'function' && hit.matches('.cdk-overlay-backdrop') && visible(hit)
          );
          return { hasSettings: true, open: false, occludedByBackdrop, hasUnknownDialog: false };
        })()`);
        if (!preTrig?.hasSettings) {
          return { hasSettings: false, modeConfirmed: false, framesConfirmed: false, x1Confirmed: false, lowerSelected: false, finalStTxt: '' };
        }
        if (preTrig.hasUnknownDialog) {
          return { hasSettings: true, modeConfirmed: false, framesConfirmed: false, x1Confirmed: false, lowerSelected: false, finalStTxt: '', blockedByUnknownDialog: true };
        }
        let trigInfo: { hasSettings: boolean; open: boolean; pt?: { x: number; y: number } } = preTrig;
        if (preTrig.occludedByBackdrop && !preTrig.open) {
          await sendEscape();
          await this.sleep(200);
          trigInfo = await this.evalJson<{ hasSettings: boolean; open: boolean; pt?: { x: number; y: number } }>(`(() => {
            ${sharedHelpersJs}
            const stBtn = document.querySelector('button[aria-label="Settings trigger"]');
            if (!stBtn || !visible(stBtn)) return { hasSettings: false, open: false };
            return { hasSettings: true, open: activePanes().length > 0, pt: centerOf(stBtn) || undefined };
          })()`);
        }
        // 1) Ensure Settings trigger panel is open via trusted CDP click
        if (!trigInfo.open && trigInfo.pt) {
          await this.nativeClickPoint(trigInfo.pt.x, trigInfo.pt.y);
          for (let i = 0; i < 10; i += 1) {
            await this.sleep(150);
            const opened = await this.evalJson<boolean>(`(() => { ${sharedHelpersJs}; return activePanes().length > 0; })()`).catch(() => false);
            if (opened) break;
          }
        }
        // 2) Select target mode (Video / Image) via trusted CDP click
        let modeConfirmed = false;
        const modeInfo = await this.evalJson<{ found: boolean; selected: boolean; pt?: { x: number; y: number } }>(`(() => {
          ${sharedHelpersJs}
          const allowed = new Set(${allowedModeLabelsJson});
          const el = panelItems().find((e) => {
            const raw = clean(e.innerText || e.textContent || '');
            return allowed.has(raw.toLowerCase()) || allowed.has(stripIcon(raw).toLowerCase());
          });
          if (!el) return { found: false, selected: false };
          return { found: true, selected: isSelected(el), pt: centerOf(el) };
        })()`);
        if (modeInfo?.found) {
          if (modeInfo.selected) {
            modeConfirmed = true;
          } else if (modeInfo.pt) {
            await this.nativeClickPoint(modeInfo.pt.x, modeInfo.pt.y);
            for (let w = 0; w < 10; w += 1) {
              await this.sleep(150);
              const sel = await this.evalJson<boolean>(`(() => {
                ${sharedHelpersJs}
                const allowed = new Set(${allowedModeLabelsJson});
                const el = panelItems().find((e) => {
                  const raw = clean(e.innerText || e.textContent || '');
                  return allowed.has(raw.toLowerCase()) || allowed.has(stripIcon(raw).toLowerCase());
                });
                return Boolean(el && isSelected(el));
              })()`).catch(() => false);
              if (sel) { modeConfirmed = true; break; }
            }
          }
        }
        // 3) Confirm Frames in video mode via trusted CDP click
        let framesConfirmed = opts.mode !== 'video';
        if (opts.mode === 'video') {
          let framesInfo: { found: boolean; selected: boolean; pt?: { x: number; y: number } | null } = { found: false, selected: false };
          for (let w = 0; w < 6; w += 1) {
            framesInfo = await this.evalJson<{ found: boolean; selected: boolean; pt?: { x: number; y: number } | null }>(`(() => {
              ${sharedHelpersJs}
              const el = panelItems().find((e) => stripIcon(e.innerText || e.textContent || '').toLowerCase() === 'frames');
              if (!el) return { found: false, selected: false };
              return { found: true, selected: isSelected(el), pt: centerOf(el) };
            })()`);
            if (framesInfo?.found) break;
            await this.sleep(150);
          }
          if (framesInfo?.found) {
            if (framesInfo.selected) {
              framesConfirmed = true;
            } else if (framesInfo.pt) {
              await this.nativeClickPoint(framesInfo.pt.x, framesInfo.pt.y);
              await this.sleep(250);
              framesConfirmed = await this.evalJson<boolean>(`(() => {
                ${sharedHelpersJs}
                const el = panelItems().find((e) => stripIcon(e.innerText || e.textContent || '').toLowerCase() === 'frames');
                return Boolean(el && isSelected(el));
              })()`).catch(() => false);
            }
          }
        }
        // 4) Select Aspect Ratio via trusted CDP click
        if (opts.aspectRatio) {
          const arInfo = await this.evalJson<{ direct?: { selected: boolean; pt: { x: number; y: number } | null }; dropdownPt?: { x: number; y: number } | null }>(`(() => {
            ${sharedHelpersJs}
            const wantedAr = ${wantedArJson};
            const arEl = panelItems().find((e) => clean(e.innerText || '').includes(wantedAr));
            if (arEl) return { direct: { selected: isSelected(arEl), pt: centerOf(arEl) } };
            for (const p of activePanes()) {
              const arBtn = p.querySelector('button[aria-label^="Aspect ratio:"]');
              if (arBtn && visible(arBtn) && !clean(arBtn.getAttribute('aria-label') || '').includes(wantedAr)) {
                return { dropdownPt: centerOf(arBtn) };
              }
            }
            return {};
          })()`);
          if (arInfo?.direct && !arInfo.direct.selected && arInfo.direct.pt) {
            await this.nativeClickPoint(arInfo.direct.pt.x, arInfo.direct.pt.y);
            await this.sleep(200);
          } else if (arInfo?.dropdownPt) {
            await this.nativeClickPoint(arInfo.dropdownPt.x, arInfo.dropdownPt.y);
            for (let w = 0; w < 8; w += 1) {
              await this.sleep(150);
              const optPt = await this.evalJson<{ x: number; y: number } | null>(`(() => {
                ${sharedHelpersJs}
                const wantedAr = ${wantedArJson};
                const arOpt = Array.from(document.querySelectorAll('.cdk-overlay-pane [role="option"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button, [data-radix-popper-content-wrapper] [role="option"], [data-radix-popper-content-wrapper] [role="menuitem"]'))
                  .find((el) => visible(el) && clean(el.innerText || '').includes(wantedAr) && !isForbiddenBtn(el));
                return arOpt ? centerOf(arOpt) : null;
              })()`).catch(() => null);
              if (optPt) {
                await this.nativeClickPoint(optPt.x, optPt.y);
                await this.sleep(200);
                break;
              }
            }
          }
        }
        // 5) Enforce x1 via trusted CDP click
        let x1Confirmed = false;
        const x1Info = await this.evalJson<{ found: boolean; countControls: number; selected: boolean; pt?: { x: number; y: number } | null; stTxt: string }>(`(() => {
          ${sharedHelpersJs}
          const stBtn = document.querySelector('button[aria-label="Settings trigger"]');
          const stTxt = stBtn && visible(stBtn) ? clean(stBtn.innerText || stBtn.textContent || '') : '';
          const countControls = panelItems().filter((e) => /^x\\s*[1-4]$/i.test(clean(e.innerText || e.textContent || '')));
          const x1El = countControls.find((e) => /^x\\s*1$/i.test(clean(e.innerText || e.textContent || '')));
          if (!x1El) return { found: false, countControls: countControls.length, selected: false, stTxt };
          return { found: true, countControls: countControls.length, selected: isSelected(x1El), pt: centerOf(x1El), stTxt };
        })()`);
        if (x1Info?.found) {
          if (x1Info.selected) {
            x1Confirmed = true;
          } else if (x1Info.pt) {
            await this.nativeClickPoint(x1Info.pt.x, x1Info.pt.y);
            await this.sleep(250);
            x1Confirmed = await this.evalJson<boolean>(`(() => {
              ${sharedHelpersJs}
              const x1El = panelItems().find((e) => /^x\\s*1$/i.test(clean(e.innerText || e.textContent || '')));
              return Boolean(x1El && isSelected(x1El));
            })()`).catch(() => false);
          }
        } else if (x1Info && x1Info.countControls === 0) {
          x1Confirmed = /\bx\s*1\b/i.test(x1Info.stTxt) && !/\bx\s*[2-9]\b/i.test(x1Info.stTxt);
        }
        // 6) Select Lower Priority (0 cr) via trusted CDP click — including opening `Select model family` dropdown
        let lowerSelected = false;
        if (opts.preferLowerPriority) {
          const lpInfo = await this.evalJson<{ already: boolean; inlinePt?: { x: number; y: number }; modelBtnPt?: { x: number; y: number } }>(`(() => {
            ${sharedHelpersJs}
            const lpEl = panelItems().find((e) => {
              const t = clean(e.innerText || e.textContent || '');
              return /lower\\s+priority/i.test(t) && !/\\bomni\\b/i.test(t);
            });
            if (lpEl) return { already: isSelected(lpEl), inlinePt: centerOf(lpEl) };
            for (const p of activePanes()) {
              const modelBtn = p.querySelector('button[aria-label="Select model family"]');
              if (!modelBtn || !visible(modelBtn)) continue;
              if (/lower\\s+priority/i.test(clean(modelBtn.innerText || ''))) return { already: true };
              return { already: false, modelBtnPt: centerOf(modelBtn) };
            }
            return { already: false };
          })()`);
          if (lpInfo?.already) {
            lowerSelected = true;
          } else if (lpInfo?.inlinePt) {
            await this.nativeClickPoint(lpInfo.inlinePt.x, lpInfo.inlinePt.y);
            await this.sleep(250);
            lowerSelected = true;
          } else if (lpInfo?.modelBtnPt) {
            await this.nativeClickPoint(lpInfo.modelBtnPt.x, lpInfo.modelBtnPt.y);
            for (let m = 0; m < 10; m += 1) {
              await this.sleep(150);
              const optPt = await this.evalJson<{ x: number; y: number } | null>(`(() => {
                ${sharedHelpersJs}
                const menuOpts = Array.from(document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane [role="menuitemradio"], .flow-model-picker-panel button, [data-radix-popper-content-wrapper] [role="menuitem"], [data-radix-popper-content-wrapper] [role="option"], [role="menu"] [role="menuitem"], [role="listbox"] [role="option"]'))
                  .filter((el) => visible(el) && !el.disabled && !isForbiddenBtn(el));
                const lpOpt =
                  menuOpts.find((el) => /veo.*lite.*lower\\s+priority/i.test(clean(el.innerText || el.textContent || '')) && !/\\bomni\\b/i.test(clean(el.innerText || el.textContent || ''))) ||
                  menuOpts.find((el) => /lower\\s+priority/i.test(clean(el.innerText || el.textContent || '')) && !/\\bomni\\b/i.test(clean(el.innerText || el.textContent || '')));
                return lpOpt ? centerOf(lpOpt) : null;
              })()`).catch(() => null);
              if (optPt) {
                await this.nativeClickPoint(optPt.x, optPt.y);
                await this.sleep(300);
                lowerSelected = await this.evalJson<boolean>(`(() => {
                  ${sharedHelpersJs}
                  for (const p of activePanes()) {
                    const modelBtn = p.querySelector('button[aria-label="Select model family"]');
                    if (modelBtn && /lower\\s+priority/i.test(clean(modelBtn.innerText || ''))) return true;
                  }
                  const stBtn = document.querySelector('button[aria-label="Settings trigger"]');
                  return Boolean(stBtn && /lower\\s+priority/i.test(clean(stBtn.innerText || '')));
                })()`).catch(() => false);
                break;
              }
            }
          }
        }
        // 7) Close Settings overlay cleanly via CDP Escape (up to 3 attempts, also verifying no lingering settings backdrop remains)
        for (let attempt = 0; attempt < 3; attempt += 1) {
          await sendEscape();
          await this.sleep(200);
          const stillOpen = await this.evalJson<boolean>(`(() => {
            ${sharedHelpersJs}
            if (activePanes().length > 0) return true;
            const hasUnknownDialog = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).some(
              (d) => visible(d) && !isSettingsModePane(d)
            );
            if (hasUnknownDialog) return false;
            return Array.from(document.querySelectorAll('.cdk-overlay-backdrop')).some(visible);
          })()`).catch(() => false);
          if (!stillOpen) break;
        }
        // 8) Read final visible Settings trigger text & strict composer Start frame chip
        const finalState = await this.evalJson<{ finalStTxt: string; composerHasStartFrameChip: boolean }>(`(() => {
          ${sharedHelpersJs}
          const freshStBtn = document.querySelector('button[aria-label="Settings trigger"]');
          const finalStTxt = freshStBtn && visible(freshStBtn) ? clean(freshStBtn.innerText || freshStBtn.textContent || '') : '';
          const findComposerRoot = (anchor) => {
            let cur = anchor && anchor.parentElement;
            for (let d = 0; cur && d < 8; d += 1, cur = cur.parentElement) {
              const triggers = cur.querySelectorAll('button[aria-label="Settings trigger"]');
              if (triggers.length > 1) return null;
              const allBoxes = cur.querySelectorAll('[role="textbox"], [data-slate-editor="true"]');
              if (allBoxes.length > 1) return null;
              if (allBoxes.length === 1) {
                return visible(allBoxes[0]) ? cur : null;
              }
            }
            return null;
          };
          const composerRoot = freshStBtn ? findComposerRoot(freshStBtn) : null;
          const startChips = composerRoot
            ? Array.from(composerRoot.querySelectorAll('button[type="button"].empty-chip'))
                .filter((b) => visible(b) && !b.disabled && clean(b.innerText || '') === 'Start')
            : [];
          return { finalStTxt, composerHasStartFrameChip: Boolean(composerRoot && startChips.length === 1) };
        })()`);
        const finalStTxt = String(finalState?.finalStTxt || '');
        if (/\bx\s*[2-9]\b/i.test(finalStTxt)) x1Confirmed = false;
        return {
          hasSettings: true,
          modeConfirmed,
          framesConfirmed,
          x1Confirmed,
          lowerSelected,
          finalStTxt,
          composerHasStartFrameChip: Boolean(finalState?.composerHasStartFrameChip),
        };
      };
      let cfg = await runConfigureAttempt();
      const triggerMatchesMode = (c: typeof cfg) =>
        Boolean(c?.finalStTxt) && doesFlowSettingsTriggerMatchMode(c.finalStTxt, opts.mode);
      const triggerAlreadyExactImage = (c: typeof cfg) =>
        opts.mode === 'image' && isFlowTriggerAlreadyExactForImage(c?.finalStTxt || '', opts.aspectRatio);
      const triggerAlreadyExactVideo = (c: typeof cfg) =>
        opts.mode === 'video' &&
        Boolean(c?.framesConfirmed || c?.composerHasStartFrameChip) &&
        isFlowTriggerAlreadyExactForVideo(c?.finalStTxt || '', opts.aspectRatio, Boolean(opts.preferLowerPriority));
      const hasAspectContradiction = (c: typeof cfg) =>
        hasFlowTriggerContradictoryAspectRatio(c?.finalStTxt || '', opts.aspectRatio);
      const missingRequiredLowerPriority = (c: typeof cfg) =>
        opts.mode === 'video' && Boolean(opts.preferLowerPriority) && !/\blower\s+priority\b/i.test(String(c?.finalStTxt || ''));
      if (
        cfg?.hasSettings &&
        !(cfg as any).blockedByUnknownDialog &&
        (hasAspectContradiction(cfg) ||
          missingRequiredLowerPriority(cfg) ||
          (!triggerAlreadyExactImage(cfg) &&
            !triggerAlreadyExactVideo(cfg) &&
            (!cfg.modeConfirmed || !triggerMatchesMode(cfg) || cfg.x1Confirmed !== true || (opts.mode === 'video' && !cfg.framesConfirmed))))
      ) {
        await this.sleep(400);
        cfg = this.cdp ? await runNativeCdpConfigureAttempt() : await runConfigureAttempt();
        // If Settings trigger is STILL stuck in the opposite mode (e.g. "🍌 Nano Banana 3" when video was requested),
        // use Flow's composer slash command (/animate / /video / /image) strictly on the active project's EMPTY composer textbox,
        // selecting ONLY a newly-opened exact slash option (Skeptic R1 #1/#2, R3 #1/#2), then re-confirm AR/x1/Lower Priority.
        if (this.cdp && cfg?.hasSettings && !(cfg as any).blockedByUnknownDialog && !triggerMatchesMode(cfg)) {
          const switchedViaSlash = await this.evalJson<boolean>(`(async () => {
            const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
            const visible = (el) => {
              if (!el || !el.isConnected) return false;
              const cs = getComputedStyle(el);
              if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
              const r = el.getBoundingClientRect?.();
              return Boolean(r && r.width >= 4 && r.height >= 4);
            };
            const stBtn = document.querySelector('button[aria-label="Settings trigger"]');
            if (!stBtn || !visible(stBtn)) return false;
            // Scope strictly to the unique composer containing this Settings trigger and exactly 1 visible textbox (Skeptic R1 #1)
            let composerRoot = null;
            let cur = stBtn.parentElement;
            for (let d = 0; cur && d < 8; d += 1, cur = cur.parentElement) {
              if (cur.querySelectorAll('button[aria-label="Settings trigger"]').length > 1) { composerRoot = null; break; }
              const boxes = cur.querySelectorAll('[role="textbox"][contenteditable="true"], [data-slate-editor="true"]');
              if (boxes.length > 1) { composerRoot = null; break; }
              if (boxes.length === 1 && visible(boxes[0])) { composerRoot = cur; break; }
            }
            if (!composerRoot) return false;
            const findComposerTextbox = () => {
              if (!composerRoot || composerRoot.isConnected === false) return null;
              const boxes = Array.from(
                composerRoot.querySelectorAll?.('[role="textbox"][contenteditable="true"], [data-slate-editor="true"]') || []
              ).filter(visible);
              return boxes.length === 1 ? boxes[0] : null;
            };
            let tb = findComposerTextbox();
            if (!tb || !visible(tb)) return false;
            // Never overwrite an existing user/agent draft (Skeptic R1 #1)
            if (clean(tb.innerText || tb.textContent || '') !== '') return false;
            // Live Flow 2026: when already in a Direct command (e.g. Animate / Video or Image),
            // typing "/" does NOT switch commands until the active command chip's "Remove command" button is clicked.
            const removeCmdBtns = Array.from(
              composerRoot.querySelectorAll?.('button[aria-label="Remove command"]') || []
            ).filter(
              (b) =>
                visible(b) &&
                !b.disabled &&
                typeof b.click === 'function' &&
                clean(b.getAttribute?.('aria-label') || '') === 'Remove command'
            );
            if (removeCmdBtns.length === 1) {
              removeCmdBtns[0].click();
              let removed = false;
              for (let r = 0; r < 10; r += 1) {
                await new Promise((res) => setTimeout(res, 150));
                const stillThere = Array.from(
                  composerRoot.querySelectorAll?.('button[aria-label="Remove command"]') || []
                ).some(visible);
                if (!stillThere) {
                  removed = true;
                  break;
                }
              }
              if (!removed) return false;
              tb = findComposerTextbox();
              if (!tb || !visible(tb)) return false;
              if (clean(tb.innerText || tb.textContent || '') !== '') return false;
            } else if (removeCmdBtns.length > 1) {
              return false;
            }
            const preTag = 'hm_pre_slash_' + Date.now();
            const optSel = 'button[role="option"], [role="option"], [role="menuitem"]';
            const preOpts = Array.from(document.querySelectorAll(optSel));
            for (const o of preOpts) o.setAttribute('data-hm-pre-slash', preTag);
            try {
              tb.focus();
              document.execCommand('insertText', false, '/');
              const primaryCmd = ${JSON.stringify(slashCmd)}.toLowerCase();
              const altCmd = ${JSON.stringify(opts.mode === 'image' ? '/image' : '/video')}.toLowerCase();
              const matchesExactCmd = (el, cmd) => {
                const t = clean(el.innerText || el.textContent || '').toLowerCase();
                // Flow 2026 prepends Material icon ligatures before slash options (e.g. "motion_blur /animate Animate a frame",
                // "image /image Generate an image", "videocam /video ..."): match exact whitespace-bounded command token.
                return t === cmd || t.startsWith(cmd + ' ') || t.endsWith(' ' + cmd) || t.includes(' ' + cmd + ' ');
              };
              const isVerifiedFlowSlashMenu = (container) => {
                if (!container || !visible(container)) return false;
                const txt = clean(container.innerText || container.textContent || '').toLowerCase();
                // Must positively prove this is Flow's Direct-generation slash menu (Skeptic R2 #1):
                // either explicitly linked via aria-controls/aria-owns on the active textbox, OR displays
                // Flow's "direct generation" / "skips agent" header, OR lists >=2 Flow slash commands (/image + /video|/animate).
                const controlledId = tb.getAttribute?.('aria-controls') || tb.getAttribute?.('aria-owns') || '';
                if (controlledId && container.id === controlledId) return true;
                if (/direct\\s+generation|skips\\s+agent/i.test(txt)) return true;
                const optsIn = Array.from(container.querySelectorAll(optSel)).filter(visible);
                const hasImg = optsIn.some((o) => matchesExactCmd(o, '/image'));
                const hasVid = optsIn.some((o) => matchesExactCmd(o, '/video') || matchesExactCmd(o, '/animate'));
                return hasImg && hasVid;
              };
              const menuSel = '.cdk-overlay-pane, [data-radix-popper-content-wrapper], [role="listbox"], [role="menu"]';
              for (let i = 0; i < 10; i += 1) {
                await new Promise(r => setTimeout(r, 150));
                const verifiedMenus = Array.from(document.querySelectorAll(menuSel)).filter(isVerifiedFlowSlashMenu);
                // Deduplicate by DOM element identity so nested .cdk-overlay-pane > [role="listbox"] never double-counts the same option (Skeptic R3 #1)
                const seenOpts = new Set();
                const newOpts = [];
                for (const m of verifiedMenus) {
                  for (const el of m.querySelectorAll(optSel)) {
                    if (seenOpts.has(el)) continue;
                    seenOpts.add(el);
                    if (visible(el) && el.getAttribute('data-hm-pre-slash') !== preTag) newOpts.push(el);
                  }
                }
                if (!newOpts.length) continue;
                const waitSettingsVisible = async () => {
                  for (let j = 0; j < 12; j += 1) {
                    await new Promise((r) => setTimeout(r, 180));
                    if (visible(document.querySelector('button[aria-label="Settings trigger"]'))) return true;
                  }
                  return visible(document.querySelector('button[aria-label="Settings trigger"]'));
                };
                const primaryHits = newOpts.filter((b) => matchesExactCmd(b, primaryCmd));
                if (primaryHits.length > 1) break; // ambiguous menu: abort safely
                if (primaryHits.length === 1) {
                  primaryHits[0].click();
                  return await waitSettingsVisible();
                }
                const altHits = primaryCmd === altCmd ? [] : newOpts.filter((b) => matchesExactCmd(b, altCmd));
                if (altHits.length > 1) break; // ambiguous menu: abort safely
                if (altHits.length === 1) {
                  altHits[0].click();
                  return await waitSettingsVisible();
                }
              }
              // Clean up ONLY the single "/" we inserted, never touching any other content
              if (clean(tb.innerText || tb.textContent || '') === '/') {
                tb.focus();
                document.execCommand('selectAll', false);
                document.execCommand('delete', false);
              }
              return false;
            } finally {
              for (const o of document.querySelectorAll('[data-hm-pre-slash]')) o.removeAttribute('data-hm-pre-slash');
            }
          })()`).catch(() => false);
          if (switchedViaSlash) {
            await this.sleep(350);
            cfg = await runNativeCdpConfigureAttempt();
          }
        }
      }
      const aspectContradicts = hasAspectContradiction(cfg);
      const lpMissing = missingRequiredLowerPriority(cfg);
      const exactImageOk = !aspectContradicts && triggerAlreadyExactImage(cfg);
      const exactVideoOk = !aspectContradicts && !lpMissing && triggerAlreadyExactVideo(cfg);
      const modeMatchesTrigger = Boolean((cfg?.modeConfirmed && triggerMatchesMode(cfg)) || exactImageOk || exactVideoOk);
      const x1Ok = Boolean(cfg?.x1Confirmed === true || exactImageOk || exactVideoOk);
      const framesOk = Boolean(opts.mode !== 'video' || cfg?.framesConfirmed || exactVideoOk);
      // Note (12/31 6:21 PM): Direct mode in Flow has no Deep Thinking toggle (only Chat/Agent mode has it).
      // Skipping ensureDeepThinkingOn() here avoids clicking Direct mode's Settings trigger and opening a stray backdrop.
      const allConfirmed = Boolean(
        cfg?.hasSettings &&
          !aspectContradicts &&
          !lpMissing &&
          modeMatchesTrigger &&
          x1Ok &&
          framesOk
      );
      return {
        ok: allConfirmed,
        directMode: Boolean(cfg?.hasSettings),
        lowerPrioritySelected: Boolean(!lpMissing && (cfg?.lowerSelected || (exactVideoOk && opts.preferLowerPriority))),
        ...(allConfirmed
          ? {}
          : !cfg?.hasSettings
            ? { reason: 'No se encontró el panel de modo directo (Settings trigger) en Flow.' }
            : aspectContradicts
              ? { reason: `La orientación en Flow no coincide con ${opts.aspectRatio} (Settings trigger muestra «${String(cfg?.finalStTxt || '').slice(0, 80)}»): se detiene sin generar.` }
              : lpMissing
                ? { reason: `No se pudo confirmar Lower Priority en Flow (Settings trigger muestra «${String(cfg?.finalStTxt || '').slice(0, 80)}»): se detiene sin generar.` }
                : !modeMatchesTrigger
                  ? { reason: `No se pudo confirmar la selección de modo ${opts.mode} en el panel de Flow${cfg?.finalStTxt ? ` (Settings trigger muestra «${cfg.finalStTxt.slice(0, 80)}»)` : ''}.` }
                  : !x1Ok
                    ? { reason: 'No se pudo confirmar positivamente la salida única (x1) en el panel de Flow: se detiene para no generar 4 tarjetas.' }
                    : { reason: 'No se pudo confirmar el modo Frames (fotograma inicial) en el panel de Flow: se detiene sin generar.' }),
      };
    } catch (e: any) {
      return { ok: false, directMode: false, lowerPrioritySelected: false, reason: String(e?.message || e).slice(0, 160) };
    }
  }

  /** Sends a prompt to the Flow Agent using ClipboardEvent('paste') + trusted CDP click on Start generation, then waits for completion. */
  async sendPromptAndWait(
    promptText: string,
    /** `again`: the names in this order that Flow may already have something under, which is not what is wanted any more */
    opts: { timeoutMs?: number; shouldStop?: () => boolean; again?: string[]; projectUrl?: string; maxTotalCredits?: number; maxCreditsPerItem?: number; preferDirectMode?: boolean; beforeClickCheck?: (point?: { x: number; y: number }) => Promise<FlowDisplayedCreditCheck> } = {}
  ): Promise<FlowSendResult> {
    return this.runActiveOp(() => this.sendPromptAndWaitInner(promptText, opts));
  }

  private async sendPromptAndWaitInner(
    promptText: string,
    opts: { timeoutMs?: number; shouldStop?: () => boolean; again?: string[]; projectUrl?: string; maxTotalCredits?: number; maxCreditsPerItem?: number; preferDirectMode?: boolean; beforeClickCheck?: (point?: { x: number; y: number }) => Promise<FlowDisplayedCreditCheck> } = {}
  ): Promise<FlowSendResult> {
    promptText = flowSafeWords(promptText);
    const timeoutMs = opts.timeoutMs || 6 * 60 * 1000;
    const shouldStop = opts.shouldStop || (() => false);
    this.creditsExceededReason = '';
    const inferredBudget = parseFlowExpectedOrderBudget(
      promptText,
      opts.maxCreditsPerItem ?? this.maxCreditsPerItem ?? FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO
    );
    this.activeOrderBudget = {
      ...inferredBudget,
      ...(opts.maxTotalCredits !== undefined ? { maxTotalCredits: opts.maxTotalCredits } : {}),
    };

    const gate0 = await this.checkGateOrLogin();
    if (gate0.blocked) return { ok: false, blocked: true, blockedReason: gate0.reason, sent: false };

    // (if it cannot be looked at, the order goes out all the same)
    if (opts.again?.length) await this.findExistingMediaNames(opts.again, { projectUrl: opts.projectUrl, asOld: true }).catch(() => null);
    this.blockedBefore = this.blockedSeen;
    if (!opts.preferDirectMode) {
      await this.ensureChatOpen();
    }
    // it may have waited for the box: «Parar» pressed meanwhile means nothing is sent
    if (shouldStop()) return { ok: false, error: 'Parado.', sent: false };
    await this.answerOldCreditsQuestion(shouldStop);
    if (this.creditsQuestionOpen) return { ok: false, blocked: true, blockedReason: CREDITS_QUESTION_OPEN, sent: false };
    if (shouldStop()) return { ok: false, error: 'Parado.', sent: false };
    await this.ensureDeepThinkingOn();
    if (shouldStop()) return { ok: false, error: 'Parado.', sent: false };

    // Capture baseline summary count so we detect the NEW Flow Agent response reliably
    const beforeSummaries = await this.evalJson<number>(
      `(() => ((document.body?.innerText || '').match(/Summary\\s*·\\s*\\d+/gi) || []).length)()`
    );
    const beforeLen = await this.evalJson<number>(`(() => (document.body?.innerText || '').length)()`);

    const pasted = await this.evalJson<{ ok: boolean; insertedLen: number; rect?: { x: number; y: number }; error?: string }>(`(async () => {
      const promptText = ${JSON.stringify(promptText)};
      const box = document.querySelector('[role="textbox"][contenteditable="true"]');
      if (!box) return { ok: false, insertedLen: 0, error: 'No se encontró la caja de prompt en Google Flow.' };
      box.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(box);
      sel.removeAllRanges();
      sel.addRange(range);
      const dt = new DataTransfer();
      dt.setData('text/plain', promptText);
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 300));
      if ((box.innerText || '').trim().length < Math.min(80, promptText.length)) {
        document.execCommand('insertText', false, promptText);
        await new Promise(r => setTimeout(r, 300));
      }
      const insertedLen = (box.innerText || '').trim().length;
      const sendBtn = document.querySelector('button[aria-label="Start generation"]')
        || Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').trim() === 'arrow_forward');
      if (!sendBtn || sendBtn.disabled) {
        return { ok: false, insertedLen, error: 'Botón Start generation no disponible o deshabilitado.' };
      }
      sendBtn.scrollIntoView({ block: 'center', inline: 'center' });
      await new Promise(r => setTimeout(r, 450));
      const r = sendBtn.getBoundingClientRect();
      return { ok: insertedLen >= Math.min(50, promptText.length), insertedLen, rect: { x: r.left + r.width / 2, y: r.top + r.height / 2 } };
    })()`);

    if (!pasted?.ok || !pasted.rect) {
      return { ok: false, error: pasted?.error || 'No se pudo pegar el prompt en Google Flow.', sent: false };
    }

    // Re-verify free credit cost & mode on the EXACT button under pasted.rect IMMEDIATELY before clicking.
    if (opts.beforeClickCheck) {
      const preClick = await opts.beforeClickCheck(pasted.rect);
      if ('reason' in preClick) {
        return { ok: false, error: preClick.reason, sent: false };
      }
    }

    // Native trusted CDP pointer click (required by Angular Material button in Flow).
    // Skeptic #5: NEVER perform an internal second-click retry on direct-mode or paid orders (maxCredits > 0)!
    await this.nativeClickPoint(pasted.rect.x, pasted.rect.y);
    await this.sleep(1500);
    const allowInternalRetryClick =
      !opts.preferDirectMode &&
      Number(opts.maxCreditsPerItem ?? 0) <= 0 &&
      Number(opts.maxTotalCredits ?? 0) <= 0;
    const retryPt = allowInternalRetryClick
      ? await this.evalJson<{ x: number; y: number } | null>(`(() => {
      const box = document.querySelector('[role="textbox"][contenteditable="true"]');
      if (!box || (box.innerText || '').trim().length < 40) return null;
      const sendBtn = document.querySelector('button[aria-label="Start generation"]')
        || Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').trim() === 'arrow_forward');
      if (!sendBtn || sendBtn.disabled) return null;
      const r = sendBtn.getBoundingClientRect();
      return r.width > 4 && r.height > 4 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
    })()`).catch(() => null)
      : null;
    if (retryPt) {
      if (opts.beforeClickCheck) {
        const preRetry = await opts.beforeClickCheck(retryPt);
        if ('reason' in preRetry) {
          return { ok: false, error: preRetry.reason, sent: true };
        }
      }
      await this.nativeClickPoint(retryPt.x, retryPt.y);
      await this.sleep(1500);
    }

    if (opts.preferDirectMode) {
      // Direct Prompting mode does not produce a Flow Agent chat "Summary · N" message.
      // Confirm no CAPTCHA/login gate or credit refusal appeared after submit, then let the direct gallery watcher pick the single new card.
      await this.sleep(1200);
      const gate = await this.checkGateOrLogin();
      if (gate.blocked) return { ok: false, blocked: true, blockedReason: gate.reason, sent: true };
      if (this.creditsExceededReason) return { ok: false, blocked: true, blockedReason: this.creditsExceededReason, sent: true };
      if (this.creditsQuestionOpen) return { ok: false, blocked: true, blockedReason: CREDITS_QUESTION_OPEN, sent: true };
      return { ok: true, sent: true };
    }

    // Wait for Flow Agent to finish working
    const startMs = Date.now();
    let sawWorking = false;
    let quietLooks = 0;
    while (Date.now() - startMs < timeoutMs) {
      // (from here on the order is in Flow's hands: who asked for it is told so, see FlowSendResult.sent)
      if (shouldStop()) return { ok: false, error: 'Parado.', sent: true };
      const gate = await this.checkGateOrLogin();
      if (gate.blocked) return { ok: false, blocked: true, blockedReason: gate.reason, sent: true };

      // Automatically confirm credit prompts ("Always approve in project") when generating Omni 1.2 Flash videos,
      // halting to ask the owner if Flow shows a higher credit cost than expected.
      if (await this.tryApproveCreditsPrompt()) {
        sawWorking = true;
        quietLooks = 0;
        continue;
      }
      if (this.creditsExceededReason) return { ok: false, blocked: true, blockedReason: this.creditsExceededReason, sent: true };
      if (this.creditsQuestionOpen) return { ok: false, blocked: true, blockedReason: CREDITS_QUESTION_OPEN, sent: true };

      const state = await this.evalJson<{
        isWorking: boolean;
        summaries: number;
        textLen: number;
        url: string;
        tail: string;
        lastSummary: string;
      }>(`(() => {
        const stopBtn = Array.from(document.querySelectorAll('button')).find(b =>
          /^(stop|cancel)$/i.test((b.getAttribute('aria-label') || '').trim()) ||
          /^(stop)$/i.test((b.innerText || '').trim())
        );
        const txt = document.body?.innerText || '';
        const summaryMatches = txt.match(/Summary\\s*·\\s*[^\\n]+/gi) || [];
        return {
          isWorking: Boolean(stopBtn) || /Thinking\\s*·\\s*\\d+s/i.test(txt.slice(-400)),
          summaries: summaryMatches.length,
          textLen: txt.length,
          url: location.href,
          tail: txt.slice(-1400),
          lastSummary: summaryMatches.length ? summaryMatches[summaryMatches.length - 1] : ''
        };
      })()`);

      if (state.isWorking) sawWorking = true;
      quietLooks = state.isWorking ? 0 : quietLooks + 1;

      const gotNewSummary = state.summaries > beforeSummaries;
      const gotTextReply = !state.isWorking && sawWorking && state.textLen > beforeLen + 40;
      const finishedAfterGrace = !state.isWorking && Date.now() - startMs > 12000 && (gotNewSummary || state.textLen > beforeLen + 40);

      // An answer shorter than the one it takes the place of does not make the page's text grow (12/24/2026: 7 minutes
      // waited for pictures that were already there): it worked, and has now been quiet for ten seconds
      const wentQuiet = sawWorking && quietLooks >= 4;

      if (!state.isWorking && (gotNewSummary || gotTextReply || finishedAfterGrace || wentQuiet)) {
        const projMatch = state.url.match(/^(https:\/\/flow\.google\.com\/project\/[a-z0-9-]+)/i);
        return {
          ok: true,
          summaryText: state.lastSummary,
          responseTail: state.tail,
          chatUrl: state.url,
          projectUrl: projMatch ? projMatch[1] : state.url,
          sent: true,
        };
      }
      await this.sleep(2500);
    }

    return { ok: false, error: `Google Flow no terminó en ${Math.round(timeoutMs / 60000)} minutos.`, sent: true };
  }

  /** Closes any open Angular Material menus/overlays cleanly via Escape so overlays never stack up. */
  async closeOverlays(): Promise<void> {
    try {
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, this.sessionId);
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, this.sessionId);
      await this.sleep(180);
    } catch {}
  }

  /**
   * Unfolds the chat. Looking at All media folds it away, and a folded chat keeps neither the last answer nor a question
   * about credits in the page (seen in Flow, 12/24/2026): to know whether there is one, it has to be open.
   */
  private async expandChatCard(): Promise<void> {
    const folded = await this.evalJson<boolean>(`(() => {
      const b = document.querySelector('button[aria-label="Expand card"]');
      if (!b) return false;
      b.click();
      return true;
    })()`).catch(() => false);
    if (folded) await this.sleep(1200);
  }

  /** Collapses the bottom Flow chat drawer and clears any tall unsent draft so All media tiles are never occluded. */
  async collapseChatCard(): Promise<void> {
    await this.evalJson(`(() => {
      const collapse = document.querySelector('button[aria-label="Collapse card"]');
      if (collapse) collapse.click();
      const box = document.querySelector('[role="textbox"][contenteditable="true"]');
      if (box) {
        const boxRect = box.getBoundingClientRect();
        const txt = (box.innerText || '').trim();
        if (txt.length > 40 || boxRect.height > 120) {
          const card = box.closest('form, [class*=composer], [class*=chat], [class*=card]') || box.parentElement?.parentElement;
          const clearBtn = card && Array.from(card.querySelectorAll('button')).find(b =>
            /^close$/i.test((b.innerText || '').trim()) || /clear|close/i.test(b.getAttribute('aria-label') || '')
          );
          if (clearBtn) {
            clearBtn.click();
          } else {
            box.focus();
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(box);
            sel.removeAllRanges();
            sel.addRange(range);
            document.execCommand('delete', false);
          }
        }
      }
    })()`).catch(() => {});
    await this.sleep(250);
  }

  /** The takes of before that are known under some names, as the page's code needs them. */
  private oldTakesOf(names: string[]): Record<string, string[]> {
    const known = names.map((n): [string, string[]] => [mediaKey(n), [...(this.oldTakes?.get(mediaKey(n)) || [])]]);
    return Object.fromEntries(known.filter(([, prints]) => prints.length));
  }

  /**
   * Scans `All media` (including virtual scroll) and returns the subset of `expectedNames` that are already rendered
   * with a thumbnail image (`<img>`) in Flow — used to skip duplicate image/video generations and verify render completion.
   *
   * What is there only as the take of before (oldTakes) is not found, and comes in `old`. `asOld`: these names are about to be
   * asked for again, and what there is under them now is remembered as that take. `filter`: what to tell the user of what is
   * missing, when there are more results blocked by Flow's filter than at the last order. `also`: names that come in `found`
   * if they are seen on the way, without looking any further for them.
   */
  async findExistingMediaNames(
    expectedNames: string[],
    opts: { projectUrl?: string; maxScrollPx?: number; asOld?: boolean; also?: string[] } = {}
  ): Promise<{ found: Set<string>; activePercentCount: number; old?: Set<string>; filter?: string }> {
    const cleanExpected = expectedNames.map((s) => String(s || '').trim()).filter(Boolean);
    if (cleanExpected.length === 0) return { found: new Set(), activePercentCount: 0 };
    await this.closeOverlays();
    await this.openAllMedia(opts.projectUrl);
    await this.collapseChatCard();
    const maxScrollPx = Number.isFinite(Number(opts.maxScrollPx)) && Number(opts.maxScrollPx) > 0 ? Math.round(Number(opts.maxScrollPx)) : 0;
    const asOld = Boolean(opts.asOld);
    const oldTakes = asOld ? {} : this.oldTakesOf(cleanExpected);
    // the tile under the pointer has no thumbnail to tell it by
    if (asOld || Object.keys(oldTakes).length) await this.nativeHoverPoint(2, 2).catch(() => {});

    type Look = { found: string[]; activePercentCount: number; old?: string[]; prints?: Record<string, string[]>; blocked?: number[] };
    const res = await this.withFramePump(() => this.evalJson<Look>(`(async () => {
      const normName = (s) => String(s || '').trim().replace(/^V\\d+\\s+/, '').replace(/,\\s*\\d+ versions?$/i, '').replace(/^(Inicial|Final|Perfil|PerfilB|Broll|Clip|ClipB|ClipC|ClipD|PlacaA|PlacaB)_0*(\\d+)_/i, '$1_$2_').toLowerCase();${takesInPage(oldTakes)}
      const targetMap = new Map();
      for (const orig of ${JSON.stringify([...(opts.also || []), ...cleanExpected])}) targetMap.set(normName(orig), orig);
      const found = new Set();
      const notAll = () => ${JSON.stringify(cleanExpected)}.some(n => !found.has(targetMap.get(normName(n))));
      const old = new Set();
      const prints = {};
      const otherPrints = [];
      const blocked = [];
      let maxPct = 0;

      // It has no name, only «Failed / This result was blocked because it may include harmful content» and some buttons
      const noteBlocked = (b) => {
        const tile = tileOf(b);
        for (let node = tile || b.parentElement, i = 0; i < 6 && node; i++, node = tile ? null : node.parentElement) {
          const words = node.innerText || '';
          if (words.length > 400) return;
          if (!/\\bfailed\\b/i.test(words)) continue;
          const r = node.getBoundingClientRect();
          const y = r.top + (scroller ? scroller.scrollTop : 0);
          // the sweep sees some tiles twice
          const seen = blocked.some(o => Math.abs(o.x - r.left) < 100 && Math.abs(o.y - y) < 100);
          if (!seen && /\\bblocked\\b|harmful|polic(y|ies)|violat/i.test(words)) blocked.push({ x: r.left, y });
          return;
        }
      };

      const scan = async () => {
        const txt = document.body?.innerText || '';
        const pcts = txt.match(/\\b\\d{1,3}%/g) || [];
        if (pcts.length > maxPct) maxPct = pcts.length;
        const inDoubt = [];
        const others = [];
        for (const tile of Array.from(document.querySelectorAll('flow-grid-tile-container'))) noteBlocked(tile);
        for (const b of Array.from(document.querySelectorAll('button'))) {
          const k1 = normName(b.getAttribute('aria-label'));
          const k2 = normName(b.innerText);
          if (k2.includes('delete_forever')) noteBlocked(b);
          const hit = targetMap.get(k1) || targetMap.get(k2);
          if (!hit && ${asOld} && /^(@|inicial_|final_|perfilb?_|broll_|clip[bcd]?_|placa[ab]_)/.test(k1 || k2)) others.push(b);
          if (!hit || found.has(hit)) continue;
          let node = b.parentElement;
          let hasMediaThumb = false;
          for (let i = 0; i < 5 && node; i++) {
            if (node.querySelector('img')) { hasMediaThumb = true; break; }
            node = node.parentElement;
          }
          if (!hasMediaThumb) continue;
          if (${asOld} || oldTakes[normName(hit)]) inDoubt.push([b, hit]);
          else found.add(hit);
        }
        if (!inDoubt.length) return;
        await Promise.all(inDoubt.map(async ([b, hit]) => {
          const key = normName(hit);
          if (${asOld}) (prints[key] = prints[key] || []).push(await printOf(b, 3));
          else if (await isOld(b, key, 3)) old.add(hit);
          else found.add(hit);
        }));
        for (const b of others.slice(0, 2)) if (otherPrints.length < 4) otherPrints.push(await printOf(b, 1));
      };

      const scroller = Array.from(document.querySelectorAll('div, main')).find(
        el => el.scrollHeight > el.clientHeight + 100 && el.clientHeight > 300
      );
      if (scroller) scroller.scrollTop = 0;
      await new Promise(r => setTimeout(r, 180));
      await scan();
      if (notAll() && scroller) {
        const step = Math.max(500, scroller.clientHeight - 80);
        const cap = ${maxScrollPx} > 0 ? Math.min(scroller.scrollHeight, ${maxScrollPx}) : scroller.scrollHeight;
        for (let y = step; y <= cap + step; y += step) {
          scroller.scrollTop = y;
          await new Promise(r => setTimeout(r, 105));
          await scan();
          if (!notAll()) break;
        }
        scroller.scrollTop = 0;
      }
      return {
        found: Array.from(found),
        activePercentCount: maxPct,
        old: Array.from(old).filter(n => !found.has(n)),
        // a picture that other names have too (one drawn for all while they load) tells nothing apart
        prints: Object.fromEntries(Object.entries(prints).map(([k, list]) => [
          k,
          list.filter(p => p && !otherPrints.includes(p) && !Object.keys(prints).some(o => o !== k && prints[o].includes(p)))
        ])),
        // … and a sweep that ended because everything was there did not see them all
        blocked: !scroller || notAll() ? blocked.map(o => Math.round(o.y)) : undefined
      };
    })()`, 120000));

    if (asOld) {
      this.oldTakes = this.oldTakes || new Map();
      for (const [key, prints] of Object.entries(res?.prints || {})) {
        if (prints.length) this.oldTakes.set(key, new Set([...(this.oldTakes.get(key) || []), ...prints]));
      }
    }
    const found = new Set<string>(res?.found || []);
    const missing = cleanExpected.filter((n) => !found.has(n)).length;
    let filter = '';
    if (res?.blocked) {
      const newlyBlocked = this.blockedBefore === undefined ? 0 : res.blocked.filter((y) => y < NEWEST_PX).length - this.blockedBefore;
      if (missing && newlyBlocked > 0) filter = newlyBlocked >= missing ? FLOW_FILTER_NOTE : FLOW_FILTER_MAYBE_NOTE;
      this.blockedSeen = res.blocked.filter((y) => y < NEWEST_BEFORE_PX).length;
    }
    return {
      found,
      activePercentCount: Number(res?.activePercentCount || 0),
      ...(res?.old?.length ? { old: new Set(res.old) } : {}),
      ...(filter ? { filter } : {}),
    };
  }

  /**
   * Waits until Flow actually finishes rendering ALL `expectedNames` in `All media` (zero `%` spinners AND
   * all expected thumbnail cards present). Critical because Flow Agent replies "Video generation has started..."
   * immediately while video tiles are still at 0%–99%. `filter`: as in findExistingMediaNames.
   */
  async waitForMediaItemsReady(
    expectedNames: string[],
    opts: { projectUrl?: string; timeoutMs?: number; shouldStop?: () => boolean } = {}
  ): Promise<{ ok: boolean; found: Set<string>; missing: string[]; blocked?: boolean; blockedReason?: string; error?: string; filter?: string }> {
    return this.runActiveOp(async () => {
      try {
        return await this.waitForNamedMedia(expectedNames, opts);
      } finally {
        // a question that comes after this is about what was asked before: the next order says no to it, and never pays it
        this.oldQuestionAnswered = false;
      }
    });
  }

  private async waitForNamedMedia(
    expectedNames: string[],
    opts: { projectUrl?: string; timeoutMs?: number; shouldStop?: () => boolean }
  ): Promise<{ ok: boolean; found: Set<string>; missing: string[]; blocked?: boolean; blockedReason?: string; error?: string; filter?: string }> {
    const cleanExpected = expectedNames.map((s) => String(s || '').trim()).filter(Boolean);
    let filter = '';
    /** what the look before this one said of Flow's filter */
    let lastLook = '';
    const timeoutMs = opts.timeoutMs || 10 * 60 * 1000;
    const shouldStop = opts.shouldStop || (() => false);
    let startMs = Date.now();
    let idleSince = 0;
    // Where credits are answered one order at a time, Flow may ask after the order was taken for finished, in a chat that
    // the look at All media keeps folded: it is unfolded now and then to answer.
    const answersOneByOne = this.approveOnce || this.refuseCredits;
    let askedChatAt = Date.now();
    let chatLooked = false;
    let looksWhileBusy = 0;
    let approvals = 0;
    // what was waiting for the answer begins now (one question for each thing at most: a button that does not take the
    // click must not keep this waiting for ever)
    const approvedNow = () => {
      idleSince = 0;
      chatLooked = false;
      looksWhileBusy = 0;
      if (++approvals <= cleanExpected.length) startMs = Date.now();
    };

    while (Date.now() - startMs < timeoutMs) {
      if (shouldStop()) return { ok: false, found: new Set(), missing: cleanExpected, error: 'Parado.' };
      const gate = await this.checkGateOrLogin();
      if (gate.blocked) {
        return { ok: false, found: new Set(), missing: cleanExpected, blocked: true, blockedReason: gate.reason };
      }

      // Also auto-click "Always approve in project" if Flow is waiting for credit confirmation on a new project
      if ((await this.tryApproveCreditsPrompt()) && answersOneByOne) approvedNow();
      if (this.creditsExceededReason) {
        return { ok: false, found: new Set(), missing: cleanExpected, blocked: true, blockedReason: this.creditsExceededReason };
      }
      if (this.creditsQuestionOpen) {
        return { ok: false, found: new Set(), missing: cleanExpected, blocked: true, blockedReason: CREDITS_QUESTION_OPEN };
      }

      // Newly rendered batch items always land at the top of All media; bound polling scan to top 24,000px (~60 newest tiles, ~2.5s)
      // so huge 387-clip projects (100k–300k px) never stall or hit CDP timeouts while polling!
      let scan: { found: Set<string>; activePercentCount: number; filter?: string };
      try {
        scan = await this.findExistingMediaNames(cleanExpected, {
          projectUrl: opts.projectUrl,
          maxScrollPx: cleanExpected.some((n) => n.startsWith('@')) ? 0 : 24000,
        });
      } catch {
        await this.sleep(4000);
        continue;
      }
      const missing = cleanExpected.filter((n) => !scan.found.has(n));
      const busy = scan.activePercentCount > 0;
      // All there. In an order to delete and make again, what is there may still be the old one, with the question open:
      // the chat is looked at once before it is believed.
      if (missing.length === 0 && !busy && (!answersOneByOne || chatLooked)) {
        return { ok: true, found: scan.found, missing: [] };
      }
      if (busy) idleSince = 0;
      else if (!idleSince) idleSince = Date.now();
      const idle = busy ? 0 : Date.now() - idleSince;
      // One look alone may count a blocked tile twice, when something new comes at the top of All media while it sweeps:
      // «all that is missing was blocked» is believed when two looks in a row say it. Until then it is only «perhaps», and
      // the wait does not end on it
      const look = scan.filter || '';
      const sure = look !== FLOW_FILTER_NOTE || lastLook === FLOW_FILTER_NOTE;
      lastLook = look;
      filter = sure ? look : FLOW_FILTER_MAYBE_NOTE;
      // A video that takes the place of another is given more time: the free ones may wait in Flow's queue for longer than a
      // minute and a half without anything seen moving, and its clip would stay with the take of before
      const again = missing.some((n) => /^clip/i.test(n) && this.oldTakes?.has(mediaKey(n)));
      const giveUp = sure && !busy && idle > (filter === FLOW_FILTER_NOTE ? 20_000 : again ? 240_000 : scan.found.size > 0 ? 45_000 : 90_000);
      // always once more before giving up
      const time = missing.length ? (busy ? Date.now() - askedChatAt > 40_000 : giveUp || (idle > 15_000 && Date.now() - askedChatAt > 25_000)) : !busy;
      if (answersOneByOne && time) {
        askedChatAt = Date.now();
        await this.expandChatCard();
        const agent = missing.length ? { ok: true } : await this.waitForAgentIdle({ timeoutMs: 25_000, shouldStop });
        if (shouldStop()) return { ok: false, found: new Set(), missing: cleanExpected, error: 'Parado.' };
        const approved = await this.tryApproveCreditsPrompt();
        if (this.creditsExceededReason) {
          return { ok: false, found: new Set(), missing: cleanExpected, blocked: true, blockedReason: this.creditsExceededReason };
        }
        if (this.creditsQuestionOpen) {
          return { ok: false, found: new Set(), missing: cleanExpected, blocked: true, blockedReason: CREDITS_QUESTION_OPEN };
        }
        // while something is missing, or the agent is still at work, the question may be yet to come (not for ever: that
        // button may be stuck)
        chatLooked = !missing.length && !approved && (agent.ok || ++looksWhileBusy > 3);
        if (approved) {
          approvedNow();
          await this.sleep(4000);
          continue;
        }
        if (!missing.length) continue;
      }
      // If Flow shows zero active % tiles for >45s and at least some cards already appeared (or >90s total), return what we have
      if (giveUp) {
        return {
          ok: missing.length === 0,
          found: scan.found,
          missing,
          error: missing.length ? `No aparecieron en Flow: ${missing.join(', ')}` : undefined,
          ...(filter ? { filter } : {}),
        };
      }
      await this.sleep(4000);
    }
    return { ok: false, found: new Set(), missing: cleanExpected, error: 'Tiempo agotado esperando el renderizado en Google Flow.', ...(filter ? { filter } : {}) };
  }

  /**
   * If Flow Agent displays a credit confirmation bar ("Generate N videos, costing X credits?"), verifies that the
   * credit cost does not exceed the expected budget before approving. If credits rise above expected (e.g. a mode
   * suddenly costs more), turns down the prompt and sets `creditsExceededReason` so the production stops to ask the owner.
   */
  async tryApproveCreditsPrompt(): Promise<boolean> {
    if (this.refuseCredits) {
      await this.turnDownCreditsPrompt();
      return false;
    }
    const found = await this.evalJson<{ x: number; y: number; cardText: string } | null>(`(() => {
      // answered one at a time, a question may stay in the chat with its buttons turned off
      const off = (b) => ${this.approveOnce} && (b.disabled || b.getAttribute('aria-disabled') === 'true');
      const btns = Array.from(document.querySelectorAll('button')).filter(b => !off(b));
      // the words of a button may come after the name of its icon, in a line of its own
      const lastLine = (b) => (b.innerText || b.getAttribute('aria-label') || '').trim().split(/\\n/).pop().trim();
      const approve =
        (${this.approveOnce} && btns.find(b => /^approve$/i.test(lastLine(b)))) ||
        btns.find(b => /always approve in project/i.test((b.innerText || b.getAttribute('aria-label') || '').trim())) ||
        btns.find(b => /^approve$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
      if (!approve) return null;
      const r = approve.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return null;
      let cardText = '';
      let mentionText = '';
      let fallbackText = '';
      let box = approve.parentElement;
      for (let i = 0; i < 10 && box && box !== document.body && box !== document.documentElement; i++) {
        const t = String(box.innerText || box.textContent || '').trim();
        if (t) {
          if (/\d+(?:[.,]\d+)?\s*(?:cr[eé]ditos?|credits?|cr)\b/i.test(t)) {
            cardText = t;
            break;
          }
          if (!mentionText && /cr[eé]ditos?|credits?|cr\b/i.test(t)) mentionText = t;
          fallbackText = t;
        }
        box = box.parentElement;
      }
      cardText = cardText || mentionText || fallbackText;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, cardText };
    })()`).catch(() => null);
    if (!found) return false;
    const budget: FlowOrderCreditBudget = this.activeOrderBudget || {
      expectedFree: false,
      expectedCount: null,
      maxCreditsPerItem: this.maxCreditsPerItem ?? FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO,
    };
    const check = checkFlowCreditsBudget(found.cardText, {
      refuseCredits: false,
      expectedFree: budget.expectedFree,
      maxTotalCredits: budget.maxTotalCredits,
      maxCreditsPerItem: budget.maxCreditsPerItem,
    });
    if (!check.allowed) {
      this.creditsExceededReason =
        check.reason || 'Flow pidió más créditos de lo esperado. Confirmar con el dueño antes de gastar.';
      (this.logLine || flowChromeLog)(`⚠️ ${this.creditsExceededReason}`);
      await this.turnDownCreditsPrompt();
      return false;
    }
    await this.nativeClickPoint(found.x, found.y);
    await this.sleep(1500);
    return true;
  }

  /**
   * Before the first order of a run, and the first one after every wait: a question about credits left open by an earlier
   * order is not about this one. Where they are answered one at a time it gets a no: what it was for is asked again when
   * its turn comes, and is never paid twice nor by a step that is free.
   */
  private async answerOldCreditsQuestion(shouldStop: () => boolean): Promise<void> {
    if (this.oldQuestionAnswered || !(this.approveOnce || this.refuseCredits)) return;
    this.oldQuestionAnswered = true;
    await this.expandChatCard();
    const refused = this.creditsRefused;
    this.creditsRefused = false;
    await this.turnDownCreditsPrompt();
    // the agent answers to that no as to anything else: an order pasted meanwhile would find the button turned off
    if (this.creditsRefused && !this.creditsQuestionOpen) await this.waitForAgentIdle({ timeoutMs: 40_000, shouldStop });
    this.creditsRefused = refused;
    // as every order finds it
    if (!this.creditsQuestionOpen) await this.collapseChatCard();
  }

  /** The same question answered with its «no», so the chat is free for the next order. Nothing is spent. */
  private async turnDownCreditsPrompt(): Promise<void> {
    const look = () =>
      this.evalJson<{ asked: boolean; x?: number; y?: number }>(`(() => {
      const words = (b) => [b.innerText, b.getAttribute('aria-label')].map(t => String(t || '').trim().split(/\\n/).pop().trim()).filter(Boolean);
      const says = (b, re) => words(b).some(t => re.test(t));
      const shown = (b) => { const r = b.getBoundingClientRect(); return r.width >= 10 && r.height >= 10; };
      // one already answered may stay in the chat with its buttons turned off
      const approve = Array.from(document.querySelectorAll('button')).find(b => says(b, /always approve in project|^approve$/i) && shown(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
      if (!approve) return { asked: false };
      let box = approve.parentElement;
      for (let i = 0; i < 5 && box; i++) {
        const no = Array.from(box.querySelectorAll('button')).find(b => says(b, /^(cancel|decline|deny|reject|dismiss|skip|stop|not now|no,? thanks|don.?t approve|no)$/i) && shown(b));
        if (no) { const r = no.getBoundingClientRect(); return { asked: true, x: r.left + r.width / 2, y: r.top + r.height / 2 }; }
        box = box.parentElement;
      }
      return { asked: true };
    })()`).catch(() => ({ asked: false }) as { asked: boolean; x?: number; y?: number });
    let seen = await look();
    if (!seen?.asked) return;
    this.creditsRefused = true;
    for (let i = 0; i < 3 && seen?.asked; i++) {
      if (seen.x !== undefined && seen.y !== undefined) await this.nativeClickPoint(seen.x, seen.y);
      await this.sleep(1500);
      seen = await look();
    }
    // left open, the next order that may spend credits would approve it: whoever is driving has to stop here
    this.creditsQuestionOpen = Boolean(seen?.asked);
  }

  /** Navigates to All media inside the active Flow project (handling Flow's `/chat/...` sub-routes and `home_storage\nAll media` link). */
  async openAllMedia(projectUrl?: string): Promise<void> {
    const cleanProj = String(projectUrl || '').trim().split('/chat/')[0].replace(/\/+$/, '');
    const curUrl = await this.evalJson<string>(`(() => location.href)()`);
    const onChatOrOther =
      /\/chat\//i.test(curUrl) ||
      Boolean(cleanProj && !curUrl.replace(/\/+$/, '').startsWith(cleanProj));
    await this.evalJson(`(() => {
      const hasAllMediaLine = (el) => {
        const aria = (el.getAttribute('aria-label') || '').trim();
        if (/^All media$/i.test(aria)) return true;
        const lines = String(el.innerText || '').split(/\\r?\\n/).map(s => s.trim()).filter(Boolean);
        return lines.some(l => /^All media$/i.test(l));
      };
      const links = Array.from(document.querySelectorAll('a[href*="/project/"]')).filter(hasAllMediaLine);
      const btns = Array.from(document.querySelectorAll('button, a')).filter(hasAllMediaLine);
      const target = ${JSON.stringify(onChatOrOther)}
        ? (links[0] || btns[0])
        : (btns.find(b => b.tagName === 'BUTTON' && /^All media$/i.test((b.getAttribute('aria-label') || '').trim())) || links[0] || btns[0]);
      if (target) target.click();
    })()`);
    await this.sleep(onChatOrOther ? 1200 : 400);
    if (cleanProj) {
      const afterUrl = await this.evalJson<string>(`(() => location.href)()`).catch(() => '');
      if (/\/chat\//i.test(afterUrl)) {
        await this.cdp.send('Page.navigate', { url: cleanProj }, this.sessionId);
        await this.sleep(2200);
      }
    }
    await this.dismissWelcomePopups();
  }

  /**
   * Skeptic #2: Reads all visible media tiles in Flow's project gallery, strictly distinguishing
   * a confirmed empty gallery (`ok: true, tiles: []`) from a failed/unmounted read (`ok: false, error`).
   */
  async readDirectGalleryTiles(
    projectUrl?: string
  ): Promise<{ ok: true; tiles: DirectGalleryTileSnapshot[] } | { ok: false; error: string }> {
    try {
      if (projectUrl) {
        const curUrl = await this.evalJson<string>(`(() => location.href)()`);
        if (/\/chat\//i.test(curUrl)) await this.openAllMedia(projectUrl);
      }
      const res = await this.evalJson<{ ok: boolean; error?: string; tiles: DirectGalleryTileSnapshot[] }>(`(() => {
        if (document.readyState !== 'complete') return { ok: false, error: 'La galería de Flow aún no terminó de cargar.', tiles: [] };
        const mounted = Boolean(document.querySelector('main, [role="main"], flow-base-prompt-box, button[aria-label="Settings trigger"]'));
        if (!mounted) return { ok: false, error: 'No se encontró la vista principal de Flow para leer la galería.', tiles: [] };
        const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const visible = (el) => {
          if (!el || !el.isConnected) return false;
          const cs = getComputedStyle(el);
          if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
          const r = el.getBoundingClientRect?.();
          return Boolean(r && r.width >= 40 && r.height >= 40);
        };
        const out = [];
        const seen = new Set();
        // Live Flow Direct Prompting uses custom Angular tile elements (<flow-video-tile>, <flow-image-tile>, <flow-media-tile>)
        // containing <img src="https://flow.google.com/asb/..."> (NEVER account avatars from ssl.gstatic.com).
        const tileSet = new Set(Array.from(document.querySelectorAll('flow-video-tile, flow-image-tile, flow-media-tile, [data-tile-id]')));
        // Skeptic R1 #1: ensure the gallery scroll container is at scrollTop=0 so Flow's real Row 1 is always mounted.
        const firstTile = tileSet.values().next().value;
        if (firstTile) {
          let sc = firstTile.parentElement;
          for (let d = 0; sc && d < 8; d += 1, sc = sc.parentElement) {
            if (sc.scrollHeight > sc.clientHeight + 40 && sc.scrollTop > 20) {
              sc.scrollTop = 0;
              break;
            }
          }
        }
        for (const img of document.querySelectorAll('img[src*="/asb/"]')) {
          const host = img.closest('flow-video-tile, flow-image-tile, flow-media-tile, [data-tile-id], [role="gridcell"], article') || img.parentElement;
          if (host) tileSet.add(host);
        }
        const actionBtnRe = /^(?:favorite|reuse prompt|download|more options|delete|edit|share)$/i;
        for (const el of tileSet) {
          if (!visible(el)) continue;
          const img = el.querySelector('img[src]');
          const vid = el.querySelector('video');
          if (!img && !vid) continue;
          const imgSrc = img ? String(img.currentSrc || img.getAttribute('src') || '').trim().split('#')[0] : '';
          const vidSrc = vid ? String(vid.currentSrc || vid.getAttribute('src') || '').trim().split('#')[0] : '';
          const vidPoster = vid ? String(vid.getAttribute('poster') || '').trim().split('#')[0] : '';
          const permId = clean(el.getAttribute('data-tile-id') || el.getAttribute('data-asset-id') || el.getAttribute('data-media-id') || '');
          const stableAsb = [imgSrc, vidPoster, vidSrc].find((u) => /\\/asb\\//i.test(u)) || '';
          const rawKey = permId || stableAsb || vidSrc || imgSrc || vidPoster;
          if (!rawKey || /ssl\\.gstatic\\.com|googleusercontent\\.com\\/a\\//i.test(rawKey) || seen.has(rawKey)) continue;
          seen.add(rawKey);
          const altKeys = Array.from(new Set([permId, imgSrc, vidSrc, vidPoster].filter((x) => x && x !== rawKey)));
          const tag = String(el.tagName || '').toUpperCase();
          const alt = clean(img?.getAttribute('alt') || '');
          const titleBtn = Array.from(el.querySelectorAll('button[aria-label]')).find((b) => {
            const a = clean(b.getAttribute('aria-label') || '');
            return Boolean(a) && !actionBtnRe.test(a);
          });
          const label = clean(titleBtn?.getAttribute('aria-label') || el.getAttribute('aria-label') || el.innerText || '');
          // Ignore our own uploaded opening-frame input files (hm_start_<ts>_<rand>.jpg) that Flow also adds to the gallery.
          if (/^hm_start_\\d+_[a-z0-9]+\\.(?:jpg|jpeg|png|webp)$/i.test(label)) continue;
          const hasSpinner = Boolean(
            el.querySelector('[role="progressbar"], mat-spinner, mat-progress-bar, .spinner, .loading') ||
            /\\b(?:generating|generando|creating|creando|queued|en cola|\\d+%)\\b/i.test(clean(el.innerText || ''))
          );
          const isVideo = Boolean(
            tag === 'FLOW-VIDEO-TILE' ||
            vid ||
            /generated video/i.test(alt) ||
            el.querySelector('[aria-label*="play" i], [data-icon="play_arrow"], .video-duration') ||
            /\\b(?:play_circle|play_arrow|videocam|0:\\d{2})\\b/i.test(clean(el.innerText || ''))
          );
          const isImage = !isVideo && Boolean(
            tag === 'FLOW-IMAGE-TILE' ||
            /generated image/i.test(alt) ||
            Boolean(imgSrc)
          );
          const imgLoaded = !img || (img.complete && img.naturalWidth >= 64 && img.naturalHeight >= 64);
          const ready = !hasSpinner && (isVideo ? Boolean(vidSrc || imgLoaded) : imgLoaded);
          const elRect = el.getBoundingClientRect?.();
          out.push({
            key: rawKey,
            ...(altKeys.length ? { altKeys } : {}),
            label: label || rawKey.slice(-32),
            kind: isVideo ? 'video' : isImage ? 'image' : 'unknown',
            ready,
            ...(imgSrc ? { imgSrc } : {}),
            ...(elRect && Number.isFinite(elRect.top) ? { topY: Math.round(elRect.top) } : {}),
          });
        }
        return { ok: true, tiles: out };
      })()`);
      if (!res || !res.ok || !Array.isArray(res.tiles)) {
        return { ok: false, error: res?.error || 'Falló la lectura de la galería de Flow.' };
      }
      return { ok: true, tiles: res.tiles };
    } catch (e: any) {
      return { ok: false, error: `Falló la lectura de la galería de Flow (${String(e?.message || e).slice(0, 120)}).` };
    }
  }

  /**
   * Skeptic #2 + R1: Captures existing gallery tile keys BEFORE clicking Generate in Direct Prompting mode.
   * Requires BOTH a minimum hydration window (2.5 s) AND 2 consecutive stable reads with no new keys and
   * no unready tiles (up to ~8 s total). Fails closed (`{ ok: false, error }`) on any read error OR if
   * the gallery is still changing/loading when the budget expires so we NEVER click Generate on an incomplete baseline.
   */
  async snapshotDirectGalleryKeys(
    projectUrl?: string,
    opts: { minSettleMs?: number; pollMs?: number; maxRounds?: number } = {}
  ): Promise<{ ok: true; keys: string[] } | { ok: false; error: string }> {
    const allKeys = new Set<string>();
    const minSettleMs = Math.max(0, Number(opts.minSettleMs ?? 2500));
    const pollMs = Math.max(10, Number(opts.pollMs ?? 450));
    const maxRounds = Math.max(3, Number(opts.maxRounds ?? 18));
    let elapsedMs = 0;
    let stableRounds = 0;
    let settled = false;
    for (let round = 0; round < maxRounds; round += 1) {
      const read = await this.readDirectGalleryTiles(projectUrl);
      if ('error' in read) return { ok: false, error: read.error };
      const prevSize = allKeys.size;
      let hasUnready = false;
      for (const t of read.tiles) {
        if (!t.ready) hasUnready = true;
        if (t.key) allKeys.add(t.key);
        if (Array.isArray(t.altKeys)) {
          for (const ak of t.altKeys) {
            if (ak) allKeys.add(ak);
          }
        }
      }
      if (round > 0 && allKeys.size === prevSize && !hasUnready) {
        stableRounds += 1;
        if (stableRounds >= 2 && elapsedMs >= minSettleMs) {
          settled = true;
          break;
        }
      } else {
        stableRounds = 0;
      }
      if (round + 1 < maxRounds) {
        await this.sleep(pollMs);
        elapsedMs += pollMs;
      }
    }
    if (!settled) {
      return {
        ok: false,
        error: 'La galería de Flow aún estaba cargando tarjetas tras esperar a que se asentara: se detiene antes de generar para no mezclar tarjetas.',
      };
    }
    return { ok: true, keys: [...allKeys] };
  }

  /**
   * Skeptic #4: Explicitly clears any stale attached frame in the Direct Prompting composer,
   * uploads the approved opening image file via CDP DOM.setFileInputFiles, and verifies
   * the attached preview matches before allowing video generation.
   */
  async attachApprovedOpeningImageDirect(
    imageFilePath: string,
    opts: { projectUrl?: string } = {}
  ): Promise<{ ok: true; attachedName: string } | { ok: false; error: string }> {
    const absPath = path.resolve(String(imageFilePath || '').trim());
    if (!absPath || !fs.existsSync(absPath)) {
      return { ok: false, error: 'Falta la imagen inicial aprobada en disco antes de animar en Flow.' };
    }
    try {
      if (opts.projectUrl) {
        const curUrl = await this.evalJson<string>(`(() => location.href)()`);
        if (/\/chat\//i.test(curUrl)) await this.openAllMedia(opts.projectUrl);
      }
      // 1) Remove any previously attached frame chip inside the composer so Flow cannot animate a stale image
      await this.evalJson(`(() => {
        const scope = document.querySelector('flow-base-prompt-box, form, [data-composer]') || document;
        const closeBtns = Array.from(scope.querySelectorAll('button[aria-label*="remove" i], button[aria-label*="clear" i], button[aria-label*="delete" i], button[aria-label*="close" i]'));
        for (const b of closeBtns) {
          if (b.closest('[role="textbox"]')) continue;
          if (b.closest('[data-attachment], .attachment, .frame-chip, .image-preview')) b.click();
        }
      })()`);
      await this.sleep(300);
      // 2) Skeptic #1 & #2: locate strictly ONE visible `button.empty-chip` ("Start") inside the active composer,
      // open its picker via native CDP click, intercept `Page.fileChooserOpened` on `Upload media`, upload a
      // uniquely named temp copy of `absPath` so an older image with the same basename can NEVER be matched,
      // require strictly 1 match in the picker, and always disable interception + close picker + delete temp copy in finally.
      const baseName = path.basename(absPath);
      const ext = path.extname(absPath) || '.jpg';
      const uniqueUploadName = `hm_start_${Date.now()}_${Math.random().toString(36).slice(2, 10)}${ext}`;
      const tempUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-flow-start-'));
      const tempUploadPath = path.join(tempUploadDir, uniqueUploadName);
      fs.copyFileSync(absPath, tempUploadPath);
      let pickerAttempted = false;
      try {
        const beforeComposerImgs = await this.evalJson<string[]>(`(() => {
          const box = document.querySelector('[role="textbox"][contenteditable="true"]');
          const composer = box?.closest?.('flow-base-prompt-box, form, [data-composer]') || document.querySelector('flow-base-prompt-box');
          if (!composer) return [];
          return Array.from(composer.querySelectorAll('img[src]')).map((i) => String(i.currentSrc || i.getAttribute('src') || '').trim()).filter(Boolean);
        })()`).catch(() => []);
        const preStartTag = `hm_pre_start_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const readStartBtnPos = () => this.evalJson<{ ok: boolean; occluded?: boolean; offViewport?: boolean; hitIsBackdrop?: boolean; x?: number; y?: number; error?: string }>(`(() => {
          const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
          const visible = (el) => {
            if (!el || !el.isConnected) return false;
            const cs = getComputedStyle(el);
            if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
            const r = el.getBoundingClientRect?.();
            return Boolean(r && r.width >= 4 && r.height >= 4);
          };
          const box = document.querySelector('[role="textbox"][contenteditable="true"]');
          const composer = box?.closest?.('flow-base-prompt-box, form, [data-composer]') || document.querySelector('flow-base-prompt-box');
          if (!composer) return { ok: false, error: 'No se encontró el compositor activo de Flow para adjuntar el fotograma inicial.' };
          const startChips = Array.from(composer.querySelectorAll('button[type="button"].empty-chip'))
            .filter((b) => visible(b) && !b.disabled && clean(b.innerText || '') === 'Start');
          if (startChips.length !== 1) {
            return {
              ok: false,
              error: 'Se esperaba exactamente 1 control Start (empty-chip) visible en el compositor activo y aparecieron ' + startChips.length + ': se detiene sin adjuntar.',
            };
          }
          // Ensure Start is scrolled inside the viewport before measuring getBoundingClientRect & elementFromPoint!
          try { startChips[0].scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
          const r = startChips[0].getBoundingClientRect();
          const x = Math.round(r.x + r.width / 2);
          const y = Math.round(r.y + r.height / 2);
          if (typeof document.elementFromPoint === 'function') {
            const hit = document.elementFromPoint(x, y);
            if (!hit) {
              return {
                ok: false,
                offViewport: true,
                occluded: false,
                error: 'El control Start en Flow quedó fuera del área visible (fuera-viewport): se detiene sin adjuntar.',
              };
            }
            const directHit = Boolean(hit === startChips[0] || startChips[0].contains(hit));
            if (!directHit) {
              const hitIsBackdrop = Boolean(visible(hit) && hit.matches?.('.cdk-overlay-backdrop'));
              const hitTag =
                String(hit.tagName || '').toLowerCase() +
                (hit.className && typeof hit.className === 'string'
                  ? '.' + hit.className.trim().split(/\\s+/).slice(0, 2).join('.')
                  : '');
              const overlaySummary = Array.from(document.querySelectorAll('.cdk-overlay-pane, [role="dialog"], [role="alertdialog"]'))
                .filter(visible)
                .map((p) => clean(p.innerText || p.textContent || '').slice(0, 120))
                .filter(Boolean)
                .slice(0, 2)
                .join(' | ');
              return {
                ok: false,
                occluded: true,
                hitIsBackdrop,
                x,
                y,
                error:
                  'El control Start en Flow está cubierto por otra capa (' +
                  hitTag +
                  (overlaySummary ? ' · overlay: «' + overlaySummary + '»' : '') +
                  '): se detiene sin adjuntar.',
              };
            }
          }
          return { ok: true, x, y };
        })()`);
        let startBtnPos = await readStartBtnPos();
        // Skeptic R2 #1: if Start was merely off-viewport (elementFromPoint === null), ONLY wait briefly and re-measure
        // after scrollIntoView — NEVER call closeOverlays(), click backdrops, or send Escape!
        if (startBtnPos && !startBtnPos.ok && startBtnPos.offViewport) {
          await this.sleep(200);
          startBtnPos = await readStartBtnPos();
        }
        // If Start is genuinely covered by an in-viewport overlay/tooltip/menu, first check visible dialogs/panes
        // (whether covered by dark backdrop OR directly by the picker panel itself — Skeptic R1 #1/#2 & doubt):
        // - If an unknown [role="dialog"]/[role="alertdialog"] is visible -> abort safely with 0 clicks & 0 Escape.
        // - If strictly ONE Flow "Select a frame image" picker (with "Upload media") is visible -> verify its unique
        //   scoped close button via elementFromPoint(cx, cy) and click ONLY that close button; if closing fails or >1
        //   distinct pickers exist, abort without falling through to generic closeOverlays/Escape.
        let skipGenericOverlayDismiss = false;
        if (startBtnPos && !startBtnPos.ok && startBtnPos.occluded) {
          const dialogCheck = await this.evalJson<{
            kind: 'none' | 'unknown_dialog' | 'picker_ambiguous' | 'picker_close_ready' | 'picker_no_close';
            x?: number;
            y?: number;
          }>(`(() => {
            const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
            const visible = (el) => {
              if (!el || !el.isConnected) return false;
              const cs = getComputedStyle(el);
              if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
              const r = el.getBoundingClientRect?.();
              return Boolean(r && r.width >= 4 && r.height >= 4);
            };
            const isFramePicker = (p) => {
              const t = clean(p.innerText || p.textContent || '');
              return /select\\s+a\\s+frame\\s+image/i.test(t) && /upload\\s+media/i.test(t);
            };
            const visibleDialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).filter(visible);
            if (visibleDialogs.some((d) => !isFramePicker(d))) {
              return { kind: 'unknown_dialog' };
            }
            const rawPickers = Array.from(document.querySelectorAll('.cdk-overlay-pane, [role="dialog"]')).filter(
              (p) => visible(p) && isFramePicker(p)
            );
            // Collapse nested .cdk-overlay-pane > [role="dialog"] into distinct top-level picker containers
            const distinctPickers = rawPickers.filter((p) => !rawPickers.some((other) => other !== p && other.contains?.(p)));
            if (distinctPickers.length === 0) return { kind: 'none' };
            if (distinctPickers.length > 1) return { kind: 'picker_ambiguous' };
            const picker = distinctPickers[0];
            const closeBtns = Array.from(picker.querySelectorAll('button')).filter((b) => {
              if (!visible(b) || b.disabled) return false;
              const txt = clean(b.innerText || b.textContent || '').toLowerCase();
              const aria = clean(b.getAttribute?.('aria-label') || '').toLowerCase();
              return txt === 'close' || aria === 'close' || /^close\\b/.test(aria);
            });
            if (closeBtns.length !== 1) return { kind: 'picker_no_close' };
            const btn = closeBtns[0];
            const r = btn.getBoundingClientRect();
            const cx = Math.round(r.left + r.width / 2);
            const cy = Math.round(r.top + r.height / 2);
            if (typeof document.elementFromPoint === 'function') {
              const hit = document.elementFromPoint(cx, cy);
              if (!hit || (hit !== btn && !btn.contains?.(hit))) return { kind: 'picker_no_close' };
            }
            return { kind: 'picker_close_ready', x: cx, y: cy };
          })()`).catch(() => ({ kind: 'none' as const }));
          if (dialogCheck?.kind === 'unknown_dialog' || dialogCheck?.kind === 'picker_ambiguous' || dialogCheck?.kind === 'picker_no_close') {
            skipGenericOverlayDismiss = true;
          } else if (dialogCheck?.kind === 'picker_close_ready' && typeof dialogCheck.x === 'number' && typeof dialogCheck.y === 'number') {
            await this.nativeClickPoint(dialogCheck.x, dialogCheck.y).catch(() => {});
            await this.sleep(350);
            startBtnPos = await readStartBtnPos();
            if (startBtnPos && !startBtnPos.ok) {
              // Picker did not close: do NOT fall through to generic Escape/closeOverlays (Skeptic R1 #1)
              skipGenericOverlayDismiss = true;
            }
          }
        }
        // If Start is STILL covered by a non-dialog in-viewport overlay/tooltip/menu, dismiss overlays via closeOverlays() +
        // CDP Escape (clicking ONLY the exact visible .cdk-overlay-backdrop returned by elementFromPoint at Start's center).
        if (!skipGenericOverlayDismiss && startBtnPos && !startBtnPos.ok && startBtnPos.occluded) {
          if (startBtnPos.hitIsBackdrop && typeof startBtnPos.x === 'number' && typeof startBtnPos.y === 'number') {
            await this.evalJson(`(() => {
              const hit = typeof document.elementFromPoint === 'function'
                ? document.elementFromPoint(${startBtnPos.x}, ${startBtnPos.y})
                : null;
              if (hit && hit.matches?.('.cdk-overlay-backdrop') && typeof hit.click === 'function') {
                const cs = getComputedStyle(hit);
                if (cs && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0) hit.click();
              }
              return true;
            })()`).catch(() => {});
          }
          await this.closeOverlays().catch(() => {});
          if (this.cdp) {
            await this.cdp
              .send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, this.sessionId)
              .catch(() => {});
            await this.cdp
              .send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, this.sessionId)
              .catch(() => {});
          }
          await this.sleep(350);
          startBtnPos = await readStartBtnPos();
          // Second pass (Skeptic R1 #1): if a dark Angular CDK backdrop still intercepts Start, NEVER click Start's own
          // coordinates and NEVER dismiss an unknown [role="dialog"]/[role="alertdialog"]. Target the EXACT topmost
          // `.cdk-overlay-backdrop` at Start's center, scan mid-edges & corners away from interactive controls via
          // `elementsFromPoint`, click that safe point natively, and fall back to Escape.
          if (
            startBtnPos &&
            !startBtnPos.ok &&
            startBtnPos.occluded &&
            startBtnPos.hitIsBackdrop &&
            typeof startBtnPos.x === 'number' &&
            typeof startBtnPos.y === 'number'
          ) {
            const safeBackdropPt = await this.evalJson<{ ok: boolean; blockedByDialog?: boolean; x?: number; y?: number }>(`(() => {
              const visible = (el) => {
                if (!el || !el.isConnected) return false;
                const cs = getComputedStyle(el);
                if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
                const r = el.getBoundingClientRect?.();
                return Boolean(r && r.width >= 4 && r.height >= 4);
              };
              const hasUnknownDialog = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).some(visible);
              if (hasUnknownDialog) return { ok: false, blockedByDialog: true };
              if (typeof document.elementFromPoint !== 'function') return { ok: false };
              const bd = document.elementFromPoint(${startBtnPos.x}, ${startBtnPos.y});
              if (!bd || !bd.matches?.('.cdk-overlay-backdrop') || !visible(bd) || typeof bd.getBoundingClientRect !== 'function') {
                return { ok: false };
              }
              const br = bd.getBoundingClientRect();
              const candidates = [
                [Math.round(br.left + br.width * 0.5), Math.round(br.top + 8)],
                [Math.round(br.left + 8), Math.round(br.top + br.height * 0.5)],
                [Math.round(br.right - 8), Math.round(br.top + br.height * 0.5)],
                [Math.round(br.left + br.width * 0.25), Math.round(br.top + 8)],
                [Math.round(br.left + br.width * 0.75), Math.round(br.top + 8)],
                [Math.round(br.left + 12), Math.round(br.top + 12)],
                [Math.round(br.right - 12), Math.round(br.top + 12)],
                [Math.round(br.left + 12), Math.round(br.bottom - 12)],
              ];
              for (const [cx, cy] of candidates) {
                if (cx <= 0 || cy <= 0) continue;
                const el = document.elementFromPoint(cx, cy);
                if (!el || el !== bd) continue;
                if (typeof document.elementsFromPoint === 'function') {
                  const stack = document.elementsFromPoint(cx, cy) || [];
                  const hasInteractiveUnder = stack.some(
                    (node) =>
                      node &&
                      node !== el &&
                      !node.matches?.('.cdk-overlay-backdrop') &&
                      Boolean(node.closest?.('button, a, input, select, textarea, [role="button"], [role="menuitem"], [contenteditable="true"]'))
                  );
                  if (hasInteractiveUnder) continue;
                }
                return { ok: true, x: cx, y: cy };
              }
              return { ok: false };
            })()`).catch(() => ({ ok: false }) as { ok: boolean; blockedByDialog?: boolean; x?: number; y?: number });
            if (!safeBackdropPt?.blockedByDialog) {
              if (safeBackdropPt?.ok && typeof safeBackdropPt.x === 'number' && typeof safeBackdropPt.y === 'number') {
                await this.nativeClickPoint(safeBackdropPt.x, safeBackdropPt.y).catch(() => {});
              }
              if (this.cdp) {
                await this.cdp
                  .send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, this.sessionId)
                  .catch(() => {});
                await this.cdp
                  .send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, this.sessionId)
                  .catch(() => {});
              }
              await this.sleep(350);
              startBtnPos = await readStartBtnPos();
            }
          }
        }
        if (!startBtnPos?.ok || typeof startBtnPos.x !== 'number' || typeof startBtnPos.y !== 'number') {
          return { ok: false, error: startBtnPos?.error || 'No se encontró el control Start en Flow.' };
        }
        const tagPreStartOverlays = () => this.evalJson(`(() => {
          const pre = ${JSON.stringify(preStartTag)};
          for (const el of document.querySelectorAll('.cdk-overlay-pane, [data-radix-popper-content-wrapper], [role="dialog"]')) {
            el.setAttribute('data-hm-pre-start', pre);
          }
          return true;
        })()`).catch(() => false);
        const clearPreStartOverlays = () => this.evalJson(`(() => {
          for (const el of document.querySelectorAll('[data-hm-pre-start]')) el.removeAttribute('data-hm-pre-start');
          return true;
        })()`).catch(() => false);
        const findStartPickerState = () => this.evalJson<{ pickerOpen: boolean; pendingOverlay?: boolean; uploadPt: { x: number; y: number } | null; ambiguous?: boolean } | { x: number; y: number } | null>(`(() => {
          const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
          const visible = (el) => {
            if (!el || !el.isConnected) return false;
            const cs = getComputedStyle(el);
            if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
            const r = el.getBoundingClientRect?.();
            return Boolean(r && r.width >= 4 && r.height >= 4);
          };
          // Plain browser JS (never rely on tsx/esbuild .toString() which injects Node-only __name helpers!).
          const resolveUniqueStartPickerUploadCandidate = (newPanes, findUploadButtonsInPane, startControlsId = '') => {
            const dedupTop = (panes) =>
              panes.filter((p, idx) => !panes.some((other, j) => j !== idx && typeof other?.contains === 'function' && other.contains(p)));
            const topAll = dedupTop(newPanes);
            if (!startControlsId) {
              const topCdk = topAll.filter((p) => Boolean(p.isCdkOrPopper));
              if (topCdk.length > 1) return { pickerOpen: true, pendingOverlay: false, ambiguous: true, button: null };
            }
            const ownedPanes = startControlsId
              ? dedupTop(newPanes.filter((p) => p.id === startControlsId))
              : topAll.filter((p) => Boolean(p.isCdkOrPopper) && Boolean(p.hasMediaPickerSignal));
            if (ownedPanes.length === 0) {
              const pendingOverlay = topAll.some((p) => Boolean(p.isCdkOrPopper));
              return { pickerOpen: false, pendingOverlay, ambiguous: false, button: null };
            }
            if (ownedPanes.length > 1) return { pickerOpen: true, pendingOverlay: false, ambiguous: true, button: null };
            const uniqueBtns = new Set();
            for (const btn of findUploadButtonsInPane(ownedPanes[0])) uniqueBtns.add(btn);
            if (uniqueBtns.size > 1) return { pickerOpen: true, pendingOverlay: false, ambiguous: true, button: null };
            if (uniqueBtns.size === 0) return { pickerOpen: true, pendingOverlay: false, ambiguous: false, button: null };
            return { pickerOpen: true, pendingOverlay: false, ambiguous: false, button: [...uniqueBtns][0] };
          };
          const pre = ${JSON.stringify(preStartTag)};
          const startAnchor = ${JSON.stringify({ x: startBtnPos.x, y: startBtnPos.y })};
          const box = document.querySelector('[role="textbox"][contenteditable="true"]');
          const composer = box?.closest?.('flow-base-prompt-box, form, [data-composer]') || document.querySelector('flow-base-prompt-box');
          const startChip = composer
            ? Array.from(composer.querySelectorAll('button[type="button"].empty-chip'))
                .find((b) => visible(b) && !b.disabled && clean(b.innerText || '') === 'Start')
            : null;
          const startControlsId = clean(startChip?.getAttribute?.('aria-controls') || startChip?.getAttribute?.('aria-owns') || '');
          const isAnchoredNearStart = (el) => {
            const r = el.getBoundingClientRect?.();
            if (!r) return false;
            const dx = Math.max(0, r.left - startAnchor.x, startAnchor.x - r.right);
            const dy = Math.max(0, r.top - startAnchor.y, startAnchor.y - r.bottom);
            return dx <= 420 && dy <= 420;
          };
          const rawNewPanes = Array.from(document.querySelectorAll('.cdk-overlay-pane, [data-radix-popper-content-wrapper], [role="dialog"]'))
            .filter((p) => {
              if (!visible(p) || p.getAttribute('data-hm-pre-start') === pre) return false;
              if (p.querySelector?.('[role="tooltip"], .credit-cost-tooltip, .mdc-tooltip--shown')) return false;
              if (p.querySelector?.('button[aria-label="Select model family"]')) return false;
              return true;
            })
            .map((el) => {
              const txt = clean(el.innerText || el.textContent || '');
              // Flow 2026 opens "Select a frame image" as a centered modal dialog (often >420 px above Start);
              // recognize it explicitly without requiring 420 px proximity to Start (already scoped to NEW panes after clicking Start).
              const isSelectFrameModal = /\\bselect\\s+a\\s+frame\\s+image\\b/i.test(txt);
              const hasMediaCue =
                isSelectFrameModal ||
                Boolean(el.querySelector?.('img[src*="/asb/"], input[placeholder*="Search" i], input[aria-label*="Search" i]')) ||
                /\\b(?:start\\s+frame|first\\s+frame|search\\s+media|recent|my\\s+media|select\\s+media)\\b/i.test(txt);
              return {
                el,
                id: clean(el.id || ''),
                isCdkOrPopper: Boolean(el.matches?.('.cdk-overlay-pane, [data-radix-popper-content-wrapper]')),
                hasMediaPickerSignal: Boolean(isSelectFrameModal || (hasMediaCue && isAnchoredNearStart(el))),
                contains: (other) => Boolean(other?.el && el.contains(other.el)),
              };
            });
          const resolved = resolveUniqueStartPickerUploadCandidate(
            rawNewPanes,
            (paneObj) => {
              const pane = paneObj.el;
              const btns = [];
              const exact = pane.querySelector('button[aria-label="Upload media"]');
              if (exact && visible(exact) && !exact.disabled) btns.push(exact);
              for (const el of pane.querySelectorAll('button')) {
                if (!visible(el) || el.disabled) continue;
                const aria = clean(el.getAttribute('aria-label') || '');
                const txt = clean(el.innerText || el.textContent || '').replace(/^(?:upload|upload_file|cloud_upload|add_photo_alternate)\\s+/i, '');
                if (/^(?:upload(?:\\s+media)?|subir(?:\\s+(?:medios?|archivo|imagen))?)$/i.test(aria) ||
                    /^(?:upload(?:\\s+media)?|subir(?:\\s+(?:medios?|archivo|imagen))?)$/i.test(txt)) {
                  btns.push(el);
                }
              }
              return btns;
            },
            startControlsId
          );
          if (!resolved.pickerOpen) return { pickerOpen: false, pendingOverlay: Boolean(resolved.pendingOverlay), uploadPt: null };
          if (resolved.ambiguous) return { pickerOpen: true, pendingOverlay: false, uploadPt: null, ambiguous: true };
          if (!resolved.button) return { pickerOpen: true, pendingOverlay: false, uploadPt: null };
          const b = resolved.button;
          const r = b.getBoundingClientRect();
          const x = Math.round(r.x + r.width / 2);
          const y = Math.round(r.y + r.height / 2);
          if (typeof document.elementFromPoint === 'function') {
            const hit = document.elementFromPoint(x, y);
            if (!hit || (hit !== b && !b.contains(hit))) return { pickerOpen: true, pendingOverlay: false, uploadPt: null };
          }
          return { pickerOpen: true, pendingOverlay: false, uploadPt: { x, y } };
        })()`).catch(() => null);
        await tagPreStartOverlays();
        let uploadBtnPt: { x: number; y: number } | null = null;
        try {
          await this.nativeClickPoint(startBtnPos.x, startBtnPos.y);
          pickerAttempted = true;
          let pickerEverOpened = false;
          for (let i = 0; i < 15; i += 1) {
            await this.sleep(200);
            const rawSt: any = await findStartPickerState();
            const st = rawSt && typeof rawSt.x === 'number' && typeof rawSt.y === 'number'
              ? { pickerOpen: true, pendingOverlay: false, uploadPt: rawSt, ambiguous: false }
              : (rawSt || { pickerOpen: false, pendingOverlay: false, uploadPt: null, ambiguous: false });
            if (st.ambiguous) {
              return { ok: false, error: 'Aparecieron varios botones «Upload media» compatibles en Flow: se detiene sin adjuntar.' };
            }
            if (st.pickerOpen || st.pendingOverlay) pickerEverOpened = true;
            if (st.uploadPt) { uploadBtnPt = st.uploadPt; break; }
            // ONLY retry clicking Start once if after 5 polls (1s) NO overlay opened at all — never click Start or re-tag while a new overlay is loading!
            if (i === 4 && !pickerEverOpened) {
              const refreshedStart = await readStartBtnPos();
              if (!refreshedStart?.ok || typeof refreshedStart.x !== 'number' || typeof refreshedStart.y !== 'number') {
                return { ok: false, error: refreshedStart?.error || 'No se encontró el control Start en Flow al reintentar.' };
              }
              await tagPreStartOverlays();
              await this.nativeClickPoint(refreshedStart.x, refreshedStart.y);
            }
          }
        } finally {
          await clearPreStartOverlays();
        }
        if (!uploadBtnPt) {
          return { ok: false, error: 'No apareció el botón «Upload media» dentro del selector Start de Flow: se detiene sin pagar.' };
        }
        await this.cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }, this.sessionId);
        let chooserParams: any = null;
        let offChooser: (() => void) | null = null;
        try {
          const chooserPromise = new Promise<any>((resolve) => {
            const timer = setTimeout(() => resolve(null), 6000);
            offChooser = this.cdp!.on('Page.fileChooserOpened', (params: any, sid?: string) => {
              if (sid && this.sessionId && sid !== this.sessionId) return;
              clearTimeout(timer);
              resolve(params);
            });
          });
          await this.nativeClickPoint(uploadBtnPt.x, uploadBtnPt.y);
          chooserParams = await chooserPromise;
          if (!chooserParams?.backendNodeId) {
            return { ok: false, error: 'Flow no abrió el selector de archivo al pulsar Upload media en Start: se detiene sin pagar.' };
          }
          await this.cdp.send(
            'DOM.setFileInputFiles',
            { backendNodeId: chooserParams.backendNodeId, files: [tempUploadPath] },
            this.sessionId
          );
        } finally {
          offChooser?.();
          await this.cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }, this.sessionId).catch(() => {});
        }
        // Wait for the uniquely named uploaded file (`uniqueUploadName`) to finish uploading in the Start picker
        // (Skeptic R4 #2: if Flow shows "image hm_start_..." without its <img> thumbnail yet, close and re-open Start
        // so Flow renders the real `/asb/<id>` thumbnail, then require a NON-EMPTY verifiable asset ID, verify
        // elementFromPoint hits the exact button, click synchronously, and confirm the Start slot itself — strictly
        // to the left of `Swap first and last frames` — carries that exact asset ID).
        let pickedUploaded = false;
        let ambiguousMatch = false;
        let expectedAssetId = '';
        let refreshedPickerOnce = false;
        for (let i = 0; i < 90; i += 1) {
          await this.sleep(500);
          const pickRes = await this.evalJson<{
            ready: boolean;
            count: number;
            cx: number;
            cy: number;
            uploading: boolean;
            needsRefresh: boolean;
            overlayOpen: boolean;
            assetId: string;
          }>(`(() => {
            const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
            const visible = (el) => {
              if (!el || !el.isConnected) return false;
              const cs = getComputedStyle(el);
              if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
              const r = el.getBoundingClientRect?.();
              return Boolean(r && r.width >= 4 && r.height >= 4);
            };
            const target = ${JSON.stringify(uniqueUploadName)}.toLowerCase();
            const btns = Array.from(document.querySelectorAll('.cdk-overlay-container button')).filter(visible);
            if (btns.length === 0) {
              const startChip = Array.from(document.querySelectorAll('button.empty-chip'))
                .find((b) => visible(b) && clean(b.innerText || '') === 'Start');
              if (startChip) startChip.click();
              return { ready: false, count: 0, cx: 0, cy: 0, uploading: false, needsRefresh: false, overlayOpen: false, assetId: '' };
            }
            const matches = btns.filter((b) => clean(b.innerText || b.getAttribute('aria-label') || '').toLowerCase().includes(target));
            if (matches.length === 0) return { ready: false, count: 0, cx: 0, cy: 0, uploading: false, needsRefresh: false, overlayOpen: true, assetId: '' };
            if (matches.length > 1) return { ready: false, count: matches.length, cx: 0, cy: 0, uploading: false, needsRefresh: false, overlayOpen: true, assetId: '' };
            const btn = matches[0];
            const btnText = clean(btn.innerText || btn.getAttribute('aria-label') || '');
            const isDisabled = Boolean(btn.disabled || btn.getAttribute('aria-disabled') === 'true');
            const isUploading = /\\buploading\\b/i.test(btnText);
            if (isDisabled || isUploading) {
              return { ready: false, count: 1, cx: 0, cy: 0, uploading: true, needsRefresh: false, overlayOpen: true, assetId: '' };
            }
            const thumbImg = btn.querySelector('img');
            if (!thumbImg) {
              // Upload finished ("image hm_start_...") without thumbnail yet -> signal one clean close+reopen of Start
              return { ready: false, count: 1, cx: 0, cy: 0, uploading: false, needsRefresh: true, overlayOpen: true, assetId: '' };
            }
            if (!thumbImg.complete || thumbImg.naturalWidth < 16) {
              return { ready: false, count: 1, cx: 0, cy: 0, uploading: true, needsRefresh: false, overlayOpen: true, assetId: '' };
            }
            const rawSrc = String(thumbImg.currentSrc || thumbImg.getAttribute('src') || '').trim();
            const asbM = /\\/asb\\/([^=?&#/]+)/i.exec(rawSrc);
            const assetId = asbM ? asbM[1] : rawSrc;
            if (!assetId) {
              return { ready: false, count: 1, cx: 0, cy: 0, uploading: true, needsRefresh: false, overlayOpen: true, assetId: '' };
            }
            const r = btn.getBoundingClientRect();
            const cx = Math.round(r.left + r.width / 2);
            const cy = Math.round(r.top + r.height / 2);
            const hitBtn = document.elementFromPoint(cx, cy)?.closest?.('button');
            if (hitBtn !== btn) {
              return { ready: false, count: 1, cx: 0, cy: 0, uploading: true, needsRefresh: false, overlayOpen: true, assetId: '' };
            }
            btn.click();
            return { ready: true, count: 1, cx, cy, uploading: false, needsRefresh: false, overlayOpen: true, assetId };
          })()`).catch(() => ({ ready: false, count: 0, cx: 0, cy: 0, uploading: false, needsRefresh: false, overlayOpen: false, assetId: '' }));
          if (pickRes?.count > 1) {
            ambiguousMatch = true;
            break;
          }
          if (pickRes?.needsRefresh && !refreshedPickerOnce) {
            refreshedPickerOnce = true;
            await this.evalJson(`(() => {
              const closeBtn = document.querySelector('.cdk-overlay-container button[aria-label="Close"]');
              if (closeBtn) closeBtn.click();
            })()`).catch(() => {});
            continue;
          }
          if (pickRes?.ready && pickRes.assetId) {
            expectedAssetId = String(pickRes.assetId);
            pickedUploaded = true;
            break;
          }
        }
        if (ambiguousMatch) {
          return { ok: false, error: `Aparecieron varias coincidencias para la imagen subida (${uniqueUploadName}) en Start: se detiene sin pagar.` };
        }
        if (!pickedUploaded || !expectedAssetId) {
          return { ok: false, error: `La imagen subida (${baseName}) no terminó de cargarse con identificador verificable en el selector Start de Flow: se detiene sin pagar.` };
        }
        // 3) Confirm the Start slot itself (strictly to the left of `Swap first and last frames`) holds the EXACT
        // verified uploaded asset (`expectedAssetId`, not in `beforeComposerImgs`)
        let confirmed = false;
        let lastDiag = '';
        for (let i = 0; i < 30; i += 1) {
          await this.sleep(500);
          const check = await this.evalJson<{ ok: boolean; stillEmptyStart: boolean; newCount: number }>(`(() => {
            const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
            const visible = (el) => {
              if (!el || !el.isConnected) return false;
              const cs = getComputedStyle(el);
              if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
              const r = el.getBoundingClientRect?.();
              return Boolean(r && r.width >= 4 && r.height >= 4);
            };
            const beforeSet = new Set(${JSON.stringify(beforeComposerImgs)});
            const expectedId = ${JSON.stringify(expectedAssetId)};
            const box = document.querySelector('[role="textbox"][contenteditable="true"]');
            const composer = box?.closest?.('flow-base-prompt-box, form, [data-composer]') || document.querySelector('flow-base-prompt-box');
            if (!composer || !expectedId) return { ok: false, stillEmptyStart: true, newCount: 0 };
            const stillEmptyStart = Array.from(composer.querySelectorAll('button.empty-chip'))
              .some((b) => visible(b) && clean(b.innerText || '') === 'Start');
            const swapBtn = composer.querySelector('button[aria-label="Swap first and last frames"]');
            if (!swapBtn || !visible(swapBtn)) return { ok: false, stillEmptyStart: true, newCount: 0 };
            const swapLeft = swapBtn.getBoundingClientRect().left;
            const extractAssetId = (s) => {
              const m = /\\/asb\\/([^=?&#/]+)/i.exec(s);
              return m ? m[1] : s;
            };
            const startMatchedImgs = Array.from(composer.querySelectorAll('img[src^="blob:"], img[src^="data:image/"], img[src*="/asb/"]'))
              .filter((img) => {
                if (!visible(img) || img.naturalWidth < 16) return false;
                const r = img.getBoundingClientRect?.();
                if (!r || r.right > swapLeft + 2) return false; // Must sit visibly in Start slot (strictly left of visible Swap), NEVER End!
                const src = String(img.currentSrc || img.getAttribute('src') || '').trim();
                if (!src || beforeSet.has(src)) return false;
                return extractAssetId(src) === expectedId;
              });
            return { ok: !stillEmptyStart && startMatchedImgs.length === 1, stillEmptyStart, newCount: startMatchedImgs.length };
          })()`).catch(() => ({ ok: false, stillEmptyStart: true, newCount: 0 }));
          lastDiag = `stillEmptyStart=${check?.stillEmptyStart} newImgs=${check?.newCount}`;
          if (check?.ok) {
            confirmed = true;
            break;
          }
        }
        if (!confirmed) {
          return { ok: false, error: `No se pudo confirmar que la imagen aprobada (${baseName}) quedó adjunta en el compositor de Flow (${lastDiag}): se detiene sin pagar.` };
        }
        return { ok: true, attachedName: baseName };
      } finally {
        if (pickerAttempted && this.cdp) {
          // Skeptic R2 #5: always check actual DOM state in finally rather than trusting an optimistic boolean
          await this.evalJson(`(() => {
            const visible = (el) => {
              if (!el || !el.isConnected) return false;
              const cs = getComputedStyle(el);
              if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
              const r = el.getBoundingClientRect?.();
              return Boolean(r && r.width >= 4 && r.height >= 4);
            };
            const closeBtn = document.querySelector('.cdk-overlay-container button[aria-label="Close"]');
            if (closeBtn && visible(closeBtn)) closeBtn.click();
          })()`).catch(() => {});
        }
        try {
          fs.rmSync(tempUploadDir, { recursive: true, force: true });
        } catch {}
      }
    } catch (e: any) {
      return { ok: false, error: `Error adjuntando la imagen inicial aprobada en Flow (${String(e?.message || e).slice(0, 120)}).` };
    }
  }

  /**
   * Skeptic #3: Downloads a direct-mode video strictly by its verified unique tile `key` (media src/ID),
   * NEVER by a potentially duplicate display label like "Video".
   */
  async downloadVideoByDirectKey1080p(
    tileKey: string,
    tileLabel: string,
    dlDir: string,
    opts: { projectUrl?: string; timeoutMs?: number; shouldStop?: () => boolean } = {}
  ): Promise<{ ok: true; filePath: string } | { ok: false; error: string }> {
    const cleanKey = String(tileKey || '').trim();
    if (!cleanKey) return { ok: false, error: 'Falta identificador verificado de la tarjeta de video para descargar.' };
    const read = await this.readDirectGalleryTiles(opts.projectUrl);
    if ('error' in read) return { ok: false, error: read.error };
    const matchesByKey = read.tiles.filter((t) => t.key === cleanKey || (Array.isArray(t.altKeys) && t.altKeys.includes(cleanKey)));
    if (matchesByKey.length !== 1) {
      return { ok: false, error: `Se esperaban 1 tarjeta con el identificador verificado y aparecieron ${matchesByKey.length}: se detiene sin descargar.` };
    }
    // Primary path for Flow 2026 Direct Prompting: locate the exact `<flow-video-tile>` by its verified unique `cleanKey`,
    // bind strictly to Chrome's `Browser.downloadWillBegin` / `Browser.downloadProgress` `guid` using `behavior: 'allowAndName'`
    // inside an isolated subdirectory (so concurrent browser downloads can NEVER cross-contaminate), verify `ftyp` MP4 header,
    // copy to a unique non-existing destination via `COPYFILE_EXCL` (never overwriting existing files), and restore default download behavior in finally.
    if (this.cdp) {
      fs.mkdirSync(dlDir, { recursive: true });
      const isolatedDlDir = fs.mkdtempSync(path.join(dlDir, '.flow_dl_'));
      let expectedGuid = '';
      let suggestedName = '';
      const dlTrack: { state: 'pending' | 'completed' | 'canceled' } = { state: 'pending' };
      let armed = false;
      const offBegin = this.cdp.on('Browser.downloadWillBegin', (params: any) => {
        if (!armed || expectedGuid) return;
        const g = String(params?.guid || '').trim();
        if (!g) return;
        expectedGuid = g;
        suggestedName = String(params?.suggestedFilename || '').trim();
      });
      const offProg = this.cdp.on('Browser.downloadProgress', (params: any) => {
        const g = String(params?.guid || '').trim();
        if (!expectedGuid || g !== expectedGuid) return;
        const st = String(params?.state || '');
        if (st === 'completed') dlTrack.state = 'completed';
        else if (st === 'canceled') dlTrack.state = 'canceled';
      });
      try {
        await this.cdp
          .send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: isolatedDlDir, eventsEnabled: true })
          .catch(() => {});
        armed = true;
        const triggered = await this.evalJson<{ ok: boolean; clicked1080p?: boolean; reason?: string }>(`(async () => {
          const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
          const visible = (el) => {
            if (!el || !el.isConnected) return false;
            const cs = getComputedStyle(el);
            if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
            const r = el.getBoundingClientRect?.();
            return Boolean(r && r.width >= 4 && r.height >= 4);
          };
          const targetKey = ${JSON.stringify(cleanKey)};
          const tiles = Array.from(document.querySelectorAll('flow-video-tile, flow-media-tile, [data-tile-id]'));
          const matched = tiles.filter((el) => {
            const permId = clean(el.getAttribute('data-tile-id') || el.getAttribute('data-asset-id') || el.getAttribute('data-media-id') || '');
            const img = el.querySelector('img[src]');
            const vid = el.querySelector('video');
            const imgSrc = img ? String(img.currentSrc || img.getAttribute('src') || '').trim().split('#')[0] : '';
            const vidSrc = vid ? String(vid.currentSrc || vid.getAttribute('src') || '').trim().split('#')[0] : '';
            const vidPoster = vid ? String(vid.getAttribute('poster') || '').trim().split('#')[0] : '';
            return permId === targetKey || imgSrc === targetKey || vidSrc === targetKey || vidPoster === targetKey;
          });
          if (matched.length !== 1) return { ok: false, reason: 'matched=' + matched.length };
          const dlBtn = matched[0].querySelector('button[aria-label="Download"]');
          if (!dlBtn) return { ok: false, reason: 'no-download-btn' };
          dlBtn.click();
          await new Promise((r) => setTimeout(r, 450));
          const menuItems = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"]')).filter(visible);
          const opt1080 = menuItems.find((b) => /1080p|upscaled/i.test(clean(b.innerText || '')));
          if (opt1080) {
            opt1080.click();
            return { ok: true, clicked1080p: true };
          }
          return { ok: true, clicked1080p: false };
        })()`).catch(() => ({ ok: false, reason: 'eval-error' }));

        if (triggered?.ok) {
          const deadline = Date.now() + Math.min(opts.timeoutMs || 5 * 60 * 1000, 3 * 60 * 1000);
          while (Date.now() < deadline) {
            if (opts.shouldStop?.()) return { ok: false, error: 'Parado.' };
            if (dlTrack.state === 'canceled') {
              return { ok: false, error: 'La descarga del video fue cancelada por Chrome.' };
            }
            if (expectedGuid && dlTrack.state === 'completed') {
              const guidPath = path.join(isolatedDlDir, expectedGuid);
              if (fs.existsSync(guidPath) && !fs.existsSync(`${guidPath}.crdownload`)) {
                const sz = fs.statSync(guidPath).size;
                if (sz > 20_000) {
                  const head = Buffer.alloc(12);
                  const fd = fs.openSync(guidPath, 'r');
                  try {
                    fs.readSync(fd, head, 0, 12, 0);
                  } finally {
                    fs.closeSync(fd);
                  }
                  if (head.toString('latin1', 4, 8) === 'ftyp') {
                    const safeBase = (path.basename(suggestedName || 'flow_video.mp4').replace(/[^A-Za-z0-9._-]/g, '_') || 'flow_video.mp4').replace(/\.mp4$/i, '');
                    const uniqueName = `${safeBase}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`;
                    const finalPath = path.join(dlDir, uniqueName);
                    fs.copyFileSync(guidPath, finalPath, fs.constants.COPYFILE_EXCL);
                    return { ok: true, filePath: finalPath };
                  }
                }
              }
            }
            await this.sleep(400);
          }
          return { ok: false, error: `Tiempo agotado esperando la descarga del video verificado (${cleanKey.slice(-24)}).` };
        }
      } finally {
        offBegin();
        offProg();
        await this.cdp
          .send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: false })
          .catch(() => {});
        try {
          fs.rmSync(isolatedDlDir, { recursive: true, force: true });
        } catch {}
      }
    }
    const cleanLabel = String(tileLabel || '').trim();
    const matchesByLabel = cleanLabel ? read.tiles.filter((t) => t.label === cleanLabel) : [];
    if (matchesByLabel.length > 1) {
      return { ok: false, error: `Etiqueta duplicada «${cleanLabel}» en la galería de Flow y no se pudo descargar directamente por identificador único: se detiene sin descargar.` };
    }
    const dl = await this.downloadVideo1080p(cleanLabel || cleanKey, dlDir, {
      projectUrl: opts.projectUrl,
      timeoutMs: opts.timeoutMs || 5 * 60 * 1000,
      shouldStop: opts.shouldStop,
    });
    if (!dl.ok || !dl.filePath) {
      return { ok: false, error: dl.error || `No se pudo descargar el video verificado (${cleanKey.slice(-24)}).` };
    }
    return { ok: true, filePath: dl.filePath };
  }

  /**
   * Downloads a `<flow-image-tile>` at full resolution (2K) via its `button[aria-label="Download"]`
   * using Chrome's `allowAndName` + `guid` in an isolated temp dir, returning a `data:image/...;base64,...` URL.
   * Avoids Flow's tiny ~288px gallery grid thumbnails that can be < 20 KB on dark scenes.
   */
  async downloadDirectImageFullResDataUrl(
    tileKey: string,
    opts: { timeoutMs?: number; shouldStop?: () => boolean } = {}
  ): Promise<string> {
    if (!this.cdp || !tileKey) return '';
    const isolatedDlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-flow-imgdl-'));
    let expectedGuid = '';
    const dlTrack: { state: 'pending' | 'completed' | 'canceled' } = { state: 'pending' };
    let armed = false;
    const offBegin = this.cdp.on('Browser.downloadWillBegin', (params: any) => {
      if (!armed || expectedGuid) return;
      const g = String(params?.guid || '').trim();
      if (g) expectedGuid = g;
    });
    const offProg = this.cdp.on('Browser.downloadProgress', (params: any) => {
      const g = String(params?.guid || '').trim();
      if (!expectedGuid || g !== expectedGuid) return;
      const st = String(params?.state || '');
      if (st === 'completed') dlTrack.state = 'completed';
      else if (st === 'canceled') dlTrack.state = 'canceled';
    });
    try {
      await this.cdp
        .send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: isolatedDlDir, eventsEnabled: true })
        .catch(() => {});
      armed = true;
      const triggered = await this.evalJson<{ ok: boolean }>(`(async () => {
        const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const visible = (el) => {
          if (!el || !el.isConnected) return false;
          const cs = getComputedStyle(el);
          if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
          const r = el.getBoundingClientRect?.();
          return Boolean(r && r.width >= 4 && r.height >= 4);
        };
        const targetKey = ${JSON.stringify(tileKey)};
        const tiles = Array.from(document.querySelectorAll('flow-image-tile, flow-media-tile, [data-tile-id]'));
        const matched = tiles.filter((el) => {
          const permId = clean(el.getAttribute('data-tile-id') || el.getAttribute('data-asset-id') || el.getAttribute('data-media-id') || '');
          const img = el.querySelector('img[src]');
          const imgSrc = img ? String(img.currentSrc || img.getAttribute('src') || '').trim().split('#')[0] : '';
          return permId === targetKey || imgSrc === targetKey;
        });
        if (matched.length !== 1) return { ok: false };
        const dlBtn = matched[0].querySelector('button[aria-label="Download"]');
        if (!dlBtn) return { ok: false };
        dlBtn.click();
        await new Promise((r) => setTimeout(r, 350));
        const menuItems = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"]')).filter(visible);
        const fullOpt = menuItems.find((b) => /2k|original|full|png|jpg/i.test(clean(b.innerText || '')));
        if (fullOpt) fullOpt.click();
        return { ok: true };
      })()`).catch(() => ({ ok: false }));
      if (!triggered?.ok) return '';
      const deadline = Date.now() + Math.min(opts.timeoutMs || 30_000, 45_000);
      while (Date.now() < deadline) {
        if (opts.shouldStop?.() || dlTrack.state === 'canceled') return '';
        if (expectedGuid && dlTrack.state === 'completed') {
          const guidPath = path.join(isolatedDlDir, expectedGuid);
          if (fs.existsSync(guidPath) && !fs.existsSync(`${guidPath}.crdownload`)) {
            const buf = fs.readFileSync(guidPath);
            if (buf.length >= 1024) {
              const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
              const isPng = buf.slice(1, 4).toString('latin1') === 'PNG';
              const isWebp = buf.slice(8, 12).toString('latin1') === 'WEBP';
              if (isJpeg || isPng || isWebp) {
                const mime = isPng ? 'image/png' : isWebp ? 'image/webp' : 'image/jpeg';
                return `data:${mime};base64,${buf.toString('base64')}`;
              }
            }
          }
          return '';
        }
        await this.sleep(300);
      }
      return '';
    } finally {
      offBegin();
      offProg();
      await this.cdp
        .send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: false })
        .catch(() => {});
      try {
        fs.rmSync(isolatedDlDir, { recursive: true, force: true });
      } catch {}
    }
  }

  /** Waits for exactly ONE new image tile (not in beforeKeys) and fetches its full-res Data URL inside Flow. */
  async waitAndFetchNewDirectImage(
    beforeKeys: string[],
    opts: { projectUrl?: string; timeoutMs?: number; shouldStop?: () => boolean } = {}
  ): Promise<{ ok: true; dataUrl: string; label: string; key: string } | { ok: false; ambiguous?: boolean; error: string }> {
    const beforeSet = new Set(beforeKeys.map((k) => String(k || '').trim()).filter(Boolean));
    const timeoutMs = opts.timeoutMs || 6 * 60 * 1000;
    const deadline = Date.now() + timeoutMs;
    const firstObservedKeys = new Set<string>();
    const tileKeysOf = (t?: DirectGalleryTileSnapshot | null): string[] =>
      t ? [t.key, ...(Array.isArray(t.altKeys) ? t.altKeys : [])].map((x) => String(x || '').trim()).filter(Boolean) : [];
    const matchesFirstObserved = (keys: string[]): boolean =>
      firstObservedKeys.size === 0 || keys.some((k) => firstObservedKeys.has(k));
    const lockFirstObserved = (keys: string[]): void => {
      if (firstObservedKeys.size === 0) {
        for (const k of keys) firstObservedKeys.add(k);
      }
    };
    const findPendingNewTileKeys = (tiles: DirectGalleryTileSnapshot[]): string[] => {
      const yVals = tiles.map((t) => (typeof t.topY === 'number' && Number.isFinite(t.topY) ? t.topY : null)).filter((v): v is number => v !== null);
      const minY = yVals.length > 0 ? Math.min(...yVals) : null;
      for (const t of tiles) {
        if (t.kind !== 'image') continue;
        if (minY !== null && (typeof t.topY !== 'number' || !Number.isFinite(t.topY) || t.topY > minY + 40)) continue;
        const ks = tileKeysOf(t);
        if (ks.length > 0 && !ks.some((k) => beforeSet.has(k))) return ks;
      }
      return [];
    };
    let wrongKindCount = 0;
    let consecutiveOkCount = 0;
    while (Date.now() < deadline) {
      if (opts.shouldStop?.()) return { ok: false, error: 'Parado.' };
      const gate = await this.checkGateOrLogin();
      if (gate.blocked) return { ok: false, error: gate.reason || 'Google Flow pidió verificación en Chrome.' };
      const read = await this.readDirectGalleryTiles(opts.projectUrl);
      if ('error' in read) {
        consecutiveOkCount = 0;
        await this.sleep(2000);
        continue;
      }
      const pick = pickUniqueNewDirectGalleryItem(beforeSet, read.tiles, 'image');
      if (pick.status === 'waiting') {
        consecutiveOkCount = 0;
        const pendingKeys = findPendingNewTileKeys(read.tiles);
        if (pendingKeys.length > 0) {
          if (!matchesFirstObserved(pendingKeys)) {
            return { ok: false, ambiguous: true, error: 'Apareció una tarjeta pendiente distinta en Flow durante la espera: se detiene sin adivinar.' };
          }
          lockFirstObserved(pendingKeys);
        }
        await this.sleep(2000);
        continue;
      }
      if (pick.status === 'ambiguous') {
        consecutiveOkCount = 0;
        const isSingleWrongKind = pick.newKeys.length === 1 && /es de tipo «(?:image|video|unknown)» y se esperaba/.test(pick.reason);
        if (isSingleWrongKind) {
          const tile = read.tiles.find((t) => String(t?.key || '').trim() === pick.newKeys[0]);
          const keys = tileKeysOf(tile).length ? tileKeysOf(tile) : [pick.newKeys[0]];
          if (!matchesFirstObserved(keys)) {
            return { ok: false, ambiguous: true, error: 'Apareció otra tarjeta distinta durante la espera en Flow: se detiene sin adivinar.' };
          }
          lockFirstObserved(keys);
          wrongKindCount += 1;
          if (wrongKindCount < 3) {
            await this.sleep(3000);
            continue;
          }
        }
        return { ok: false, ambiguous: true, error: pick.reason };
      }
      if (pick.status === 'ok') {
        const keys = tileKeysOf(pick.item);
        if (!matchesFirstObserved(keys)) {
          return {
            ok: false,
            ambiguous: true,
            error: 'Apareció una tarjeta distinta en Flow durante la espera: se detiene sin adivinar.',
          };
        }
        lockFirstObserved(keys);
        // Skeptic R1 #3 + R2 #2: require 2 consecutive stable image polls (2 s apart) on the same card identity before downloading.
        consecutiveOkCount += 1;
        if (consecutiveOkCount < 2) {
          await this.sleep(2000);
          continue;
        }
        // Prefer full-res download button (2K PNG/JPG, never <20 KB dark-scene thumbnails); fall back to imgSrc fetch.
        let dataUrl = await this.downloadDirectImageFullResDataUrl(pick.item.key, {
          timeoutMs: 30_000,
          shouldStop: opts.shouldStop,
        }).catch(() => '');
        if (!dataUrl) {
          const src = pick.item.imgSrc || pick.item.key;
          dataUrl = await this.evalJson<string>(`(async () => {
            try {
              const resp = await fetch(${JSON.stringify(src)}, { credentials: 'include' });
              if (!resp.ok) return '';
              const blob = await resp.blob();
              return await new Promise((resolve) => {
                const r = new FileReader();
                r.onload = () => resolve(typeof r.result === 'string' ? r.result : '');
                r.onerror = () => resolve('');
                r.readAsDataURL(blob);
              });
            } catch { return ''; }
          })()`).catch(() => '');
        }
        if (dataUrl && dataUrl.startsWith('data:image/')) {
          return { ok: true, dataUrl, label: pick.item.label, key: pick.item.key };
        }
        return { ok: false, error: `No se pudo leer la imagen nueva de Flow (${pick.item.label}).` };
      }
      await this.sleep(2000);
    }
    return { ok: false, error: 'Flow no devolvió ninguna imagen nueva en modo directo dentro del tiempo límite.' };
  }

  /** Waits for exactly ONE new video tile (not in beforeKeys) and downloads it strictly by its verified key. */
  async waitAndDownloadNewDirectVideo1080p(
    beforeKeys: string[],
    dlDir: string,
    opts: { projectUrl?: string; timeoutMs?: number; shouldStop?: () => boolean } = {}
  ): Promise<{ ok: true; filePath: string; label: string; key: string } | { ok: false; ambiguous?: boolean; error: string }> {
    const beforeSet = new Set(beforeKeys.map((k) => String(k || '').trim()).filter(Boolean));
    const timeoutMs = opts.timeoutMs || 10 * 60 * 1000;
    const deadline = Date.now() + timeoutMs;
    const firstObservedKeys = new Set<string>();
    const tileKeysOf = (t?: DirectGalleryTileSnapshot | null): string[] =>
      t ? [t.key, ...(Array.isArray(t.altKeys) ? t.altKeys : [])].map((x) => String(x || '').trim()).filter(Boolean) : [];
    const matchesFirstObserved = (keys: string[]): boolean =>
      firstObservedKeys.size === 0 || keys.some((k) => firstObservedKeys.has(k));
    const lockFirstObserved = (keys: string[]): void => {
      if (firstObservedKeys.size === 0) {
        for (const k of keys) firstObservedKeys.add(k);
      }
    };
    const findPendingNewTileKeys = (tiles: DirectGalleryTileSnapshot[]): string[] => {
      const yVals = tiles.map((t) => (typeof t.topY === 'number' && Number.isFinite(t.topY) ? t.topY : null)).filter((v): v is number => v !== null);
      const minY = yVals.length > 0 ? Math.min(...yVals) : null;
      for (const t of tiles) {
        // Skeptic R1 #1: when waiting for a video, NEVER lock firstObserved onto a stray image or lower-row/unpositioned tile!
        if (t.kind !== 'video') continue;
        if (minY !== null && (typeof t.topY !== 'number' || !Number.isFinite(t.topY) || t.topY > minY + 40)) continue;
        const ks = tileKeysOf(t);
        if (ks.length > 0 && !ks.some((k) => beforeSet.has(k))) return ks;
      }
      return [];
    };
    let wrongKindCount = 0;
    while (Date.now() < deadline) {
      if (opts.shouldStop?.()) return { ok: false, error: 'Parado.' };
      const gate = await this.checkGateOrLogin();
      if (gate.blocked) return { ok: false, error: gate.reason || 'Google Flow pidió verificación en Chrome.' };
      const read = await this.readDirectGalleryTiles(opts.projectUrl);
      if ('error' in read) {
        await this.sleep(3000);
        continue;
      }
      const pick = pickUniqueNewDirectGalleryItem(beforeSet, read.tiles, 'video');
      if (pick.status === 'waiting') {
        const pendingKeys = findPendingNewTileKeys(read.tiles);
        if (pendingKeys.length > 0) {
          if (!matchesFirstObserved(pendingKeys)) {
            return { ok: false, ambiguous: true, error: 'Apareció una tarjeta pendiente distinta en Flow durante la espera: se detiene sin adivinar.' };
          }
          lockFirstObserved(pendingKeys);
        }
        await this.sleep(3000);
        continue;
      }
      if (pick.status === 'ambiguous') {
        // Allow up to 2 hydration re-polls (6 s) when a single new tile initially renders its <img> thumbnail before <video>/play mounts.
        const isSingleWrongKind = pick.newKeys.length === 1 && /es de tipo «(?:image|video|unknown)» y se esperaba/.test(pick.reason);
        if (isSingleWrongKind) {
          const tile = read.tiles.find((t) => String(t?.key || '').trim() === pick.newKeys[0]);
          const keys = tileKeysOf(tile).length ? tileKeysOf(tile) : [pick.newKeys[0]];
          if (!matchesFirstObserved(keys)) {
            return { ok: false, ambiguous: true, error: 'Apareció otra tarjeta distinta durante la espera en Flow: se detiene sin adivinar.' };
          }
          lockFirstObserved(keys);
          wrongKindCount += 1;
          if (wrongKindCount < 3) {
            await this.sleep(3000);
            continue;
          }
        }
        return { ok: false, ambiguous: true, error: pick.reason };
      }
      if (pick.status === 'ok') {
        const keys = tileKeysOf(pick.item);
        if (!matchesFirstObserved(keys)) {
          return {
            ok: false,
            ambiguous: true,
            error: 'Apareció una tarjeta distinta en Flow durante la espera: se detiene sin adivinar.',
          };
        }
        lockFirstObserved(keys);
        const dl = await this.downloadVideoByDirectKey1080p(pick.item.key, pick.item.label, dlDir, {
          projectUrl: opts.projectUrl,
          timeoutMs: 5 * 60 * 1000,
          shouldStop: opts.shouldStop,
        });
        if ('error' in dl) {
          return { ok: false, error: dl.error };
        }
        return { ok: true, filePath: dl.filePath, label: pick.item.label, key: pick.item.key };
      }
      await this.sleep(3000);
    }
    return { ok: false, error: 'Flow no devolvió ningún video nuevo en modo directo dentro del tiempo límite.' };
  }

  /**
   * Fetches an image by its exact Flow media name (e.g. `@Female_Pirate_Boarder_A_1720` or `Inicial_1_create_an_image_in_16_9`)
   * directly inside the authenticated Flow tab as a Data URL (for temporary Gemini `imageCheck` without permanent downloads).
   */
  async fetchMediaImageDataUrl(exactName: string, projectUrl?: string): Promise<string> {
    await this.closeOverlays();
    await this.openAllMedia(projectUrl);
    await this.collapseChatCard();
    const oldTakes = this.oldTakesOf([exactName]);
    if (Object.keys(oldTakes).length) await this.nativeHoverPoint(2, 2).catch(() => {});
    // Scroll All media from top to bottom looking for button[aria-label="<exactName>"] (normalizing zero-padding 01 vs 1)
    const imgSrc = await this.withFramePump(() => this.evalJson<string>(`(async () => {
      const normName = (s) => String(s || '').trim().replace(/^V\\d+\\s+/, '').replace(/,\\s*\\d+ versions?$/i, '').replace(/^(Inicial|Final|Perfil|PerfilB|Broll|Clip|ClipB|ClipC|ClipD|PlacaA|PlacaB)_0*(\\d+)_/i, '$1_$2_').toLowerCase();${takesInPage(oldTakes)}
      const target = normName(${JSON.stringify(exactName)});
      // the picture of before, only when there is no other
      let oldSrc = '';
      const findImgForName = async () => {
        const tiles = Array.from(document.querySelectorAll('button')).filter(
          b => normName(b.getAttribute('aria-label')) === target || normName(b.innerText) === target
        );
        const isNew = await firstNew(tiles, target, 3);
        const labelBtn = isNew || tiles[0];
        if (!labelBtn) return '';
        let node = labelBtn.parentElement;
        for (let i = 0; i < 5 && node; i++) {
          const img = node.querySelector('img[src*="flow.google.com/asb/"], img[src^="https://"], img[src^="blob:"]');
          if (img && img.src && isNew) return img.src;
          if (img && img.src) { oldSrc = oldSrc || img.src; return ''; }
          node = node.parentElement;
        }
        return '';
      };
      const scroller = Array.from(document.querySelectorAll('div, main')).find(
        el => el.scrollHeight > el.clientHeight + 100 && el.clientHeight > 300
      );
      if (scroller) scroller.scrollTop = 0;
      await new Promise(r => setTimeout(r, 180));
      let src = await findImgForName();
      if (src) return src;
      if (scroller) {
        const step = Math.max(500, scroller.clientHeight - 80);
        for (let y = step; y <= scroller.scrollHeight + step; y += step) {
          scroller.scrollTop = y;
          await new Promise(r => setTimeout(r, 105));
          src = await findImgForName();
          if (src) return src;
        }
      }
      return oldSrc;
    })()`, 120000));

    if (!imgSrc) return '';

    const dataUrl = await this.evalJson<string>(`(async () => {
      const r = await fetch(${JSON.stringify(imgSrc)}, { credentials: 'include' });
      if (!r.ok) return '';
      const blob = await r.blob();
      return await new Promise((resolve) => {
        const fr = new FileReader();
        fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : '');
        fr.onerror = () => resolve('');
        fr.readAsDataURL(blob);
      });
    })()`, 45000);
    return String(dataUrl || '');
  }

  /**
   * Pastes and submits a prompt to Flow Agent WITHOUT waiting for completion — allows sending next-batch images
   * or video generations while a single `1080p Upscaled` job is running on Flow's backend.
   */
  async sendPromptNonBlocking(promptText: string): Promise<{ ok: boolean; blocked?: boolean; blockedReason?: string; error?: string; sent: boolean }> {
    promptText = flowSafeWords(promptText);
    const gate0 = await this.checkGateOrLogin();
    if (gate0.blocked) return { ok: false, blocked: true, blockedReason: gate0.reason, sent: false };

    this.blockedBefore = this.blockedSeen;
    this.creditsExceededReason = '';
    this.activeOrderBudget = parseFlowExpectedOrderBudget(
      promptText,
      this.maxCreditsPerItem ?? FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO
    );
    await this.ensureMuted();
    await this.ensureChatOpen();
    await this.ensureDeepThinkingOn();

    const pasted = await this.evalJson<{ ok: boolean; insertedLen: number; rect?: { x: number; y: number }; error?: string }>(`(async () => {
      const promptText = ${JSON.stringify(promptText)};
      const box = document.querySelector('[role="textbox"][contenteditable="true"]');
      if (!box) return { ok: false, insertedLen: 0, error: 'No se encontró la caja de prompt en Google Flow.' };
      box.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(box);
      sel.removeAllRanges();
      sel.addRange(range);
      const dt = new DataTransfer();
      dt.setData('text/plain', promptText);
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 300));
      if ((box.innerText || '').trim().length < Math.min(80, promptText.length)) {
        document.execCommand('insertText', false, promptText);
        await new Promise(r => setTimeout(r, 300));
      }
      const insertedLen = (box.innerText || '').trim().length;
      const sendBtn = document.querySelector('button[aria-label="Start generation"]')
        || Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').trim() === 'arrow_forward');
      if (!sendBtn || sendBtn.disabled) {
        return { ok: false, insertedLen, error: 'Botón Start generation no disponible o deshabilitado.' };
      }
      sendBtn.scrollIntoView({ block: 'center', inline: 'center' });
      await new Promise(r => setTimeout(r, 450));
      const r = sendBtn.getBoundingClientRect();
      return { ok: insertedLen >= Math.min(50, promptText.length), insertedLen, rect: { x: r.left + r.width / 2, y: r.top + r.height / 2 } };
    })()`);

    if (!pasted?.ok || !pasted.rect) {
      await this.collapseChatCard();
      return { ok: false, error: pasted?.error || 'No se pudo pegar el prompt en Google Flow.', sent: false };
    }
    await this.nativeClickPoint(pasted.rect.x, pasted.rect.y);
    await this.sleep(1400);

    // Verify the prompt actually left the composer; retry once with fresh coordinates if Flow's layout shifted
    for (let retry = 0; retry < 2; retry++) {
      const stillPending = await this.evalJson<{ remaining: number; rect?: { x: number; y: number } }>(`(() => {
        const box = document.querySelector('[role="textbox"][contenteditable="true"]');
        const remaining = (box?.innerText || '').trim().length;
        if (remaining < 40) return { remaining };
        const sendBtn = document.querySelector('button[aria-label="Start generation"]')
          || Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').trim() === 'arrow_forward');
        if (!sendBtn || sendBtn.disabled) return { remaining };
        const r = sendBtn.getBoundingClientRect();
        return { remaining, rect: r.width > 4 && r.height > 4 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : undefined };
      })()`).catch(() => ({ remaining: 0, rect: undefined }));
      if (!stillPending || stillPending.remaining < 40) {
        await this.collapseChatCard();
        return { ok: true, sent: true };
      }
      if (retry === 0 && stillPending.rect) {
        await this.nativeClickPoint(stillPending.rect.x, stillPending.rect.y);
        await this.sleep(1500);
      }
    }

    // Never leave an unsent 500px-tall draft blocking All media clicks
    await this.collapseChatCard();
    return { ok: false, error: 'Google Flow no envió el prompt pre-enviado (se limpió el borrador para no tapar All media).', sent: true };
  }

  /** Waits until any currently-running Flow Agent generation finishes (e.g. a batch pre-sent during 1080p upscaling). */
  async waitForAgentIdle(opts: { timeoutMs?: number; shouldStop?: () => boolean } = {}): Promise<{ ok: boolean; blocked?: boolean; blockedReason?: string; error?: string; sent: boolean }> {
    return this.runActiveOp(async () => {
      const timeoutMs = opts.timeoutMs || 7 * 60 * 1000;
      const shouldStop = opts.shouldStop || (() => false);
      const startMs = Date.now();
      while (Date.now() - startMs < timeoutMs) {
        if (shouldStop()) return { ok: false, error: 'Parado.', sent: true };
        const gate = await this.checkGateOrLogin();
        if (gate.blocked) return { ok: false, blocked: true, blockedReason: gate.reason, sent: true };
        const busy = await this.evalJson<boolean>(`(() => {
        const stopBtn = Array.from(document.querySelectorAll('button')).find(b => /^stop$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
        const pct = /\\b\\d{1,2}%\\b/.test(document.body?.innerText || '');
        return Boolean(stopBtn || pct);
      })()`);
        if (!busy) return { ok: true, sent: true };
        await this.sleep(2500);
      }
      return { ok: false, error: 'Google Flow tardó demasiado en terminar la generación pre-enviada.', sent: true };
    });
  }

  /**
   * Triggers a single `1080p Upscaled` (`0 credits` on Ultra) download via `More options → Download → 1080p Upscaled`
   * WITHOUT blocking until the file finishes — allowing the caller to run Gemini review or send next-batch images/clips
   * while Flow upscales this one clip in the background.
   */
  async triggerVideo1080pDownload(
    exactClipName: string,
    downloadDir: string,
    opts: { projectUrl?: string } = {}
  ): Promise<{ ok: boolean; beforeFiles?: Map<string, number>; error?: string; missing?: boolean }> {
    return this.runActiveOp(() => this.triggerVideo1080pDownloadInner(exactClipName, downloadDir, opts));
  }

  private async triggerVideo1080pDownloadInner(
    exactClipName: string,
    downloadDir: string,
    opts: { projectUrl?: string } = {}
  ): Promise<{ ok: boolean; beforeFiles?: Map<string, number>; error?: string; missing?: boolean }> {
    fs.mkdirSync(downloadDir, { recursive: true });
    await this.ensureMuted();

    // Remove any stale orphaned temp downloads matching this exact clip (e.g. left over from a prior crash)
    // so Chrome overwriting the same filename is NEVER missed.
    const normClipPrefix = String(exactClipName || '')
      .trim()
      .replace(/^(Clip[BCD]?)_0*(\d+)_/i, '$1_$2_')
      .toLowerCase();
    for (const f of fs.readdirSync(downloadDir)) {
      const lf = f.toLowerCase().replace(/^(clip[bcd]?)_0*(\d+)_/i, '$1_$2_');
      if (normClipPrefix && lf.startsWith(normClipPrefix)) {
        try {
          fs.rmSync(path.join(downloadDir, f), { force: true });
        } catch {}
      }
    }

    // Configure isolated temp download directory via CDP (browser-level)
    await this.cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
      eventsEnabled: true,
    });

    const beforeFiles = new Map<string, number>();
    for (const f of fs.readdirSync(downloadDir)) {
      try {
        beforeFiles.set(f, fs.statSync(path.join(downloadDir, f)).mtimeMs);
      } catch {
        beforeFiles.set(f, 0);
      }
    }
    await this.closeOverlays();
    await this.openAllMedia(opts.projectUrl);
    await this.collapseChatCard();

    // The take of before may still be there, next to the new one: it is never the one that is brought
    const oldTakes = this.oldTakesOf([exactClipName]);
    if (Object.keys(oldTakes).length) await this.nativeHoverPoint(2, 2).catch(() => {});

    // Find the video tile by button[aria-label="<exactClipName>"] and scroll it into the TOP unobstructed zone
    // (safely below Flow's ~80px sticky top toolbar and well above the bottom chat card).
    const locateAndScrollTile = async () =>
      this.withFramePump(() => this.evalJson<{ ok: boolean; tilePoint?: { x: number; y: number }; error?: string; missing?: boolean }>(`(async () => {
        const normName = (s) => String(s || '').trim().replace(/^V\\d+\\s+/, '').replace(/,\\s*\\d+ versions?$/i, '').replace(/^(Inicial|Final|Perfil|PerfilB|Broll|Clip|ClipB|ClipC|ClipD|PlacaA|PlacaB)_0*(\\d+)_/i, '$1_$2_').toLowerCase();${takesInPage(oldTakes)}
        const target = normName(${JSON.stringify(exactClipName)});
        let onlyOld = false;
        const findTile = async () => {
          const tiles = Array.from(document.querySelectorAll('button')).filter(
            b => normName(b.getAttribute('aria-label')) === target || normName(b.innerText) === target
          );
          const labelBtn = await firstNew(tiles, target, 3);
          onlyOld = onlyOld || (tiles.length > 0 && !labelBtn);
          if (!labelBtn) return null;
          labelBtn.scrollIntoView({ block: 'start', inline: 'center' });
          let node = labelBtn.parentElement;
          for (let i = 0; i < 5 && node; i++) {
            const img = node.querySelector('img');
            if (img) return img;
            node = node.parentElement;
          }
          return labelBtn;
        };
        let scroller = Array.from(document.querySelectorAll('div, main')).find(
          el => el.scrollHeight > el.clientHeight + 100 && el.clientHeight > 300
        );
        if (scroller) scroller.scrollTop = 0;
        await new Promise(r => setTimeout(r, 180));
        let el = await findTile();
        if (!el && scroller) {
          const step = Math.max(500, scroller.clientHeight - 80);
          for (let y = step; y <= scroller.scrollHeight + step; y += step) {
            scroller.scrollTop = y;
            await new Promise(r => setTimeout(r, 105));
            el = await findTile();
            if (el) break;
          }
        }
        if (!el) {
          // Last try, only when the sweep above found nothing: the list is the scrollable box around a tile that is
          // on screen, which may not be the first big box of the page.
          const big = (n) => n && n.scrollHeight > n.clientHeight + 100 && n.clientHeight > 300;
          const anyTile = Array.from(document.querySelectorAll('button')).find(
            b => /^(@|Inicial_|Final_|PerfilB?_|Broll_|Clip[BCD]?_|Placa[AB]_)/i.test(String(b.getAttribute('aria-label') || b.innerText || '').trim())
          );
          let alt = anyTile ? anyTile.parentElement : null;
          while (alt && !big(alt)) alt = alt.parentElement;
          if (alt && alt !== scroller) {
            alt.scrollTop = 0;
            await new Promise(r => setTimeout(r, 180));
            el = await findTile();
            const step = Math.max(500, alt.clientHeight - 80);
            for (let y = step; !el && y <= alt.scrollHeight + step; y += step) {
              alt.scrollTop = y;
              await new Promise(r => setTimeout(r, 105));
              el = await findTile();
            }
            if (el) scroller = alt;
          }
        }
        if (!el && onlyOld) return { ok: false, missing: true, error: 'Flow no hizo otro: en All media solo está el de antes (' + target + ').' };
        if (!el) {
          const hiddenTab = document.visibilityState !== 'visible';
          return {
            ok: false,
            missing: !hiddenTab,
            error: 'No se encontró el clip en All media: ' + target +
              (hiddenTab ? ' (causa probable: Flow está en segundo plano, con otra pestaña de esa ventana delante, y su lista no se redibuja)' : ''),
          };
        }
        el.scrollIntoView({ block: 'start', inline: 'center' });
        if (scroller) scroller.scrollTop = Math.max(0, scroller.scrollTop - 110);
        await new Promise(r => setTimeout(r, 280));
        const r = el.getBoundingClientRect();
        return { ok: true, tilePoint: { x: r.left + r.width / 2, y: Math.max(115, r.top + Math.min(r.height * 0.35, 140)) } };
      })()`, 120000));

    const located0 = await locateAndScrollTile();
    if (!located0?.ok || !located0.tilePoint) {
      return { ok: false, missing: located0?.missing, error: located0?.error || `No se encontró ${exactClipName} en Flow.` };
    }

    const queryMoreButton = () =>
      this.evalJson<{ x: number; y: number; hitOk: boolean } | null>(`(async () => {
        const normName = (s) => String(s || '').trim().replace(/^V\\d+\\s+/, '').replace(/,\\s*\\d+ versions?$/i, '').replace(/^(Inicial|Final|Perfil|PerfilB|Broll|Clip|ClipB|ClipC|ClipD|PlacaA|PlacaB)_0*(\\d+)_/i, '$1_$2_').toLowerCase();${takesInPage(oldTakes)}
        const target = normName(${JSON.stringify(exactClipName)});
        // (the one wanted has the pointer on it, and no thumbnail: that is not to be an old take)
        const labelBtn = await firstNew(Array.from(document.querySelectorAll('button')).filter(
          b => normName(b.getAttribute('aria-label')) === target || normName(b.innerText) === target
        ), target, 1);
        let node = labelBtn?.parentElement;
        let moreBtn = null;
        for (let i = 0; i < 6 && node; i++) {
          moreBtn = node.querySelector('button[aria-label="More options"], button[aria-label="More"]');
          if (moreBtn) break;
          node = node.parentElement;
        }
        if (!moreBtn) return null;
        const r = moreBtn.getBoundingClientRect();
        if (r.width <= 4 || r.height <= 4) return null;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        const hitOk = Boolean(hit && (hit === moreBtn || moreBtn.contains(hit)));
        return { x: cx, y: cy, hitOk };
      })()`);

    const queryMenuItem = (mode: 'download' | '1080p') =>
      this.evalJson<{ ok: boolean; point?: { x: number; y: number }; hitOk?: boolean; items?: string[] }>(
        mode === 'download'
          ? `(() => {
              const items = Array.from(document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item')).filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 10 && r.height > 10;
              });
              const isDownloadItem = (el) => {
                const lines = String(el.innerText || '').split(/\\r?\\n/).map(s => s.trim()).filter(Boolean);
                return lines.some(l => /^download$/i.test(l)) || (el.getAttribute('aria-haspopup') === 'menu' && /\\bdownload\\b/i.test(el.innerText || ''));
              };
              const hit = items.find(isDownloadItem);
              if (!hit) return { ok: false, items: items.map(x => (x.innerText || '').replace(/\\s+/g, ' ').trim()) };
              const r = hit.getBoundingClientRect();
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const topEl = document.elementFromPoint(cx, cy);
              const hitOk = Boolean(topEl && (topEl === hit || hit.contains(topEl)));
              return { ok: true, point: { x: cx, y: cy }, hitOk };
            })()`
          : `(() => {
              const items = Array.from(document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item')).filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 10 && r.height > 10;
              });
              const hit = items.find(e => /\\b1080p\\b/i.test(e.innerText || '') && !/\\b4k\\b|\\b720p\\b/i.test(e.innerText || ''));
              if (!hit) return { ok: false, items: items.map(x => (x.innerText || '').replace(/\\s+/g, ' ').trim()) };
              const r = hit.getBoundingClientRect();
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const topEl = document.elementFromPoint(cx, cy);
              const hitOk = Boolean(topEl && (topEl === hit || hit.contains(topEl)));
              return { ok: true, point: { x: cx, y: cy }, hitOk };
            })()`
      );

    const waitMenuItem = async (mode: 'download' | '1080p', maxWaitMs = 1500) => {
      const start = Date.now();
      let lastItems: string[] = [];
      while (Date.now() - start < maxWaitMs) {
        const res = await queryMenuItem(mode);
        if (res?.ok && res.point) {
          // Wait briefly for Angular Material's menu open animation to finish, then re-read final settled coords
          await this.sleep(260);
          const settled = await queryMenuItem(mode);
          if (settled?.ok && settled.point && settled.hitOk !== false) return settled;
          if (settled?.ok && settled.point) return settled;
          return res;
        }
        lastItems = res?.items || [];
        await this.sleep(150);
      }
      return { ok: false, items: lastItems };
    };

    let tilePoint = located0.tilePoint;
    let lastError = `No se pudo abrir el menú de descarga 1080p en ${exactClipName}.`;

    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await this.closeOverlays();
        await this.collapseChatCard();
        await this.sleep(300);
        const reloc = await locateAndScrollTile();
        if (reloc?.ok && reloc.tilePoint) tilePoint = reloc.tilePoint;
      }

      // Step 1: Hover tile silently (mute guard already active) and wait until Flow activates More options
      // (before CSS :hover engages, elementFromPoint at morePt hits the underlying IMG instead of the button).
      await this.nativeHoverPoint(tilePoint.x, tilePoint.y);
      await this.sleep(350);

      let morePt = await queryMoreButton();
      if (morePt && !morePt.hitOk) {
        for (let hTry = 0; hTry < 4; hTry++) {
          await this.nativeHoverPoint(tilePoint.x + (hTry % 2 === 0 ? 4 : -4), tilePoint.y + 4);
          await this.sleep(200);
          morePt = await queryMoreButton();
          if (morePt?.hitOk) break;
          if (morePt) {
            await this.nativeHoverPoint(morePt.x, morePt.y);
            await this.sleep(200);
            morePt = await queryMoreButton();
            if (morePt?.hitOk) break;
          }
        }
      }

      if (!morePt) {
        lastError = `No apareció el botón More options en ${exactClipName}.`;
        continue;
      }

      // Step 2: Click "More options" (never blind-click the underlying IMG if hover didn't expose pointer-events;
      // fall back to direct button.click() when hitOk is false so we never accidentally open the media lightbox).
      if (morePt.hitOk) {
        await this.nativeClickPoint(morePt.x, morePt.y);
      } else {
        await this.evalJson(`(async () => {
          const normName = (s) => String(s || '').trim().replace(/^V\\d+\\s+/, '').replace(/,\\s*\\d+ versions?$/i, '').replace(/^(Inicial|Final|Perfil|PerfilB|Broll|Clip|ClipB|ClipC|ClipD|PlacaA|PlacaB)_0*(\\d+)_/i, '$1_$2_').toLowerCase();${takesInPage(oldTakes)}
          const target = normName(${JSON.stringify(exactClipName)});
          const labelBtn = await firstNew(Array.from(document.querySelectorAll('button')).filter(
            b => normName(b.getAttribute('aria-label')) === target || normName(b.innerText) === target
          ), target, 1);
          let node = labelBtn?.parentElement;
          for (let i = 0; i < 6 && node; i++) {
            const btn = node.querySelector('button[aria-label="More options"], button[aria-label="More"]');
            if (btn) { btn.click(); return true; }
            node = node.parentElement;
          }
          return false;
        })()`);
      }
      const dlMenuPt = await waitMenuItem('download', 1500);
      if (!dlMenuPt?.ok || !dlMenuPt.point) {
        lastError = `No apareció la opción Download en More options (${(dlMenuPt?.items || []).join(', ')}).`;
        continue;
      }

      // Step 3: HOVER "Download" FIRST (Angular Material matMenuTriggerFor opens nested submenus cleanly on hover;
      // clicking before hover can leave the submenu closed or race the enter animation). Fallback to click only if needed.
      await this.nativeHoverPoint(dlMenuPt.point.x, dlMenuPt.point.y);
      let opt1080Pt = await waitMenuItem('1080p', 1200);
      if (!opt1080Pt?.ok || !opt1080Pt.point) {
        await this.nativeClickPoint(dlMenuPt.point.x, dlMenuPt.point.y);
        opt1080Pt = await waitMenuItem('1080p', 1500);
      }
      if (!opt1080Pt?.ok || !opt1080Pt.point) {
        lastError = `No apareció la opción 1080p Upscaled (${(opt1080Pt?.items || []).join(', ')}).`;
        continue;
      }

      // Step 4: Click settled "1080p Upscaled" (0 credits, strictly excluding 4K and 720p) and VERIFY the menu closed
      await this.nativeClickPoint(opt1080Pt.point.x, opt1080Pt.point.y);
      let menuClosed = false;
      for (let cTry = 0; cTry < 6; cTry++) {
        await this.sleep(160);
        const stillOpen = await queryMenuItem('1080p');
        if (!stillOpen?.ok) {
          menuClosed = true;
          break;
        }
        if (cTry === 2 && stillOpen.point) {
          // One extra click on freshly measured coordinates if Angular Material swallowed the first click
          await this.nativeClickPoint(stillOpen.point.x, stillOpen.point.y);
        }
      }
      if (!menuClosed) {
        lastError = `El menú 1080p Upscaled no reaccionó al clic en ${exactClipName}.`;
        continue;
      }
      await this.sleep(300);
      return { ok: true, beforeFiles };
    }

    await this.closeOverlays();
    return { ok: false, error: lastError };
  }

  /** Waits for a previously triggered `1080p Upscaled` file to land and finish writing in `downloadDir`. */
  async waitForDownloadedFile(
    exactClipName: string,
    downloadDir: string,
    beforeFiles: Map<string, number> | Set<string>,
    opts: { timeoutMs?: number; shouldStop?: () => boolean } = {}
  ): Promise<{ ok: boolean; filePath?: string; error?: string }> {
    return this.runActiveOp(async () => {
      const timeoutMs = opts.timeoutMs || 5 * 60 * 1000;
      const shouldStop = opts.shouldStop || (() => false);
      const startMs = Date.now();
      const own = flowClipKeyOf(exactClipName);
      const isFreshDownload = (f: string): boolean => {
        if (/\.(crdownload|tmp|part)$/i.test(f) || !/\.(mp4|mov|webm)$/i.test(f)) return false;
        // a slow download of another scene, asked for earlier, may land now: it carries that scene's name (12/24/2026)
        const whose = flowClipKeyOf(f);
        if (own && whose && whose !== own) return false;
        if (beforeFiles instanceof Map) {
          if (!beforeFiles.has(f)) return true;
          try {
            const curMtime = fs.statSync(path.join(downloadDir, f)).mtimeMs;
            return curMtime > (beforeFiles.get(f) || 0) + 500;
          } catch {
            return false;
          }
        }
        return !beforeFiles.has(f);
      };
      while (Date.now() - startMs < timeoutMs) {
        if (shouldStop()) return { ok: false, error: 'Parado.' };
        const nowFiles = fs.readdirSync(downloadDir);
        const completed = nowFiles.find(isFreshDownload);
        if (completed) {
          const full = path.join(downloadDir, completed);
          try {
            const st1 = fs.statSync(full);
            await this.sleep(600);
            const st2 = fs.statSync(full);
            if (st2.size > 50_000 && st2.size === st1.size) {
              return { ok: true, filePath: full };
            }
          } catch {}
        }
        await this.sleep(1500);
      }
      return { ok: false, error: `La descarga 1080p de ${exactClipName} no terminó en ${Math.round(timeoutMs / 60000)} minutos.` };
    });
  }

  /**
   * Downloads a generated video clip from Flow explicitly selecting the `1080p Upscaled` option (`0 credits` on Ultra)
   * into `downloadDir` via CDP Browser.setDownloadBehavior and returns the saved file path.
   */
  async downloadVideo1080p(
    exactClipName: string,
    downloadDir: string,
    opts: { projectUrl?: string; timeoutMs?: number; shouldStop?: () => boolean } = {}
  ): Promise<{ ok: boolean; filePath?: string; error?: string }> {
    return this.runActiveOp(async () => {
      const trig = await this.triggerVideo1080pDownload(exactClipName, downloadDir, { projectUrl: opts.projectUrl });
      if (!trig.ok || !trig.beforeFiles) {
        return { ok: false, error: trig.error || 'No se pudo iniciar la descarga 1080p en Flow.' };
      }
      return this.waitForDownloadedFile(exactClipName, downloadDir, trig.beforeFiles, {
        timeoutMs: opts.timeoutMs,
        shouldStop: opts.shouldStop,
      });
    });
  }

  /**
   * Reads text, aria-label, button-anchored hover tooltip, and (in Direct Prompting `/image`, `/video`, `/animate`)
   * the newly opened `Settings trigger` overlay of the EXACT generation submit button plus the active model/mode selector
   * WITHOUT clicking generate.
   * - Excludes all prompt editor elements (`[role="textbox"]`, `[contenteditable="true"]`, `textarea`, `input`) and
   *   hidden/offscreen text nodes (`display:none`, `visibility:hidden`, `opacity:0`, `aria-hidden="true"`) everywhere.
   * - Discards stale/pre-existing or unrelated tooltips/overlays (uses `data-hm-pre` snapshot + `aria-describedby`/anchor rect).
   * - Always opens `Settings trigger` if `requireLowerPriority` is true and `Lower Priority` is not yet confirmed, even when
   *   the button or tooltip already says `0 credits`. Never bypasses Agent mode.
   */
  async verifyZeroCreditsDisplayed(opts: {
    requireLowerPriority?: boolean;
    requireVideoMode?: boolean;
    requireImageMode?: boolean;
    point?: { x: number; y: number };
    /** Allow the exact composer button to be disabled ONLY during pre-paste check while the prompt textbox is empty. */
    allowDisabledWhenEmpty?: boolean;
  } = {}): Promise<FlowDisplayedCreditCheck> {
    return this.verifyCreditsDisplayed({ ...opts, maxCredits: 0 });
  }

  async verifyCreditsDisplayed(opts: {
    maxCredits?: number;
    requireLowerPriority?: boolean;
    requireVideoMode?: boolean;
    requireImageMode?: boolean;
    point?: { x: number; y: number };
    allowDisabledWhenEmpty?: boolean;
  } = {}): Promise<FlowDisplayedCreditCheck> {
    try {
      await this.clearStuckLoadingOverlay();
      const pt = opts.point && Number.isFinite(opts.point.x) && Number.isFinite(opts.point.y) ? opts.point : null;
      const allowDisabledWhenEmpty = Boolean(!pt && opts.allowDisabledWhenEmpty);
      const visibleHelperJs = `
        const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const visible = (el) => {
          if (!el || !el.isConnected) return false;
          const cs = getComputedStyle(el);
          if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || parseFloat(cs.opacity) <= 0) return false;
          const r = el.getBoundingClientRect?.();
          return Boolean(r && r.width >= 4 && r.height >= 4);
        };
        const editorSel = ${JSON.stringify(FLOW_EDITOR_EXCLUDE_SELECTOR)};
        const isInsideEditor = (el) => Boolean(el && (el.matches?.(editorSel) || el.closest?.(editorSel)));
        const rectObj = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
        const anchoredNear = (a, b, maxDist) => {
          const dx = Math.max(0, a.left - b.right, b.left - a.right);
          const dy = Math.max(0, a.top - b.bottom, b.top - a.bottom);
          return Number.isFinite(dx) && Number.isFinite(dy) && dx <= maxDist && dy <= maxDist;
        };
        const visibleNonEditorText = (root) => {
          if (!root || !visible(root) || isInsideEditor(root)) return '';
          const parts = [];
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            const val = clean(node.nodeValue || '');
            if (!val) continue;
            const parent = node.parentElement;
            if (!parent || isInsideEditor(parent)) continue;
            let ok = true;
            for (let cur = parent; cur; cur = cur === root ? null : cur.parentElement) {
              if (cur.getAttribute?.('aria-hidden') === 'true') { ok = false; break; }
              const cs = getComputedStyle(cur);
              if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || parseFloat(cs.opacity) <= 0) {
                ok = false;
                break;
              }
              const r = cur.getBoundingClientRect?.();
              if (!r || r.width < 1 || r.height < 1) { ok = false; break; }
              if (cur === root) break;
            }
            if (ok) parts.push(val);
          }
          return clean(parts.join(' '));
        };
      `;
      const rawSnap = await this.evalJson<{
        buttonText: string;
        buttonAriaLabel: string;
        selectedModeText: string;
        btnCenter: { x: number; y: number } | null;
        btnRect: FlowRect | null;
        describedByIds: string[];
        btnDisabled: boolean;
        settingsTriggerCenter: { x: number; y: number } | null;
        settingsTriggerRect: FlowRect | null;
        inAgentModeWithoutPrice: boolean;
      } | null>(`(() => {
        ${visibleHelperJs}
        const pt = ${JSON.stringify(pt)};
        const allowDisabledWhenEmpty = ${JSON.stringify(allowDisabledWhenEmpty)};
        const isExactStartGenerationBtn = (b) => /^start generation$/i.test(clean(b.getAttribute('aria-label')));
        const isComposerSubmitBtn = (b) => {
          const aria = clean(b.getAttribute('aria-label'));
          const txt = clean(b.innerText);
          if (isExactStartGenerationBtn(b)) return true;
          // Never confuse Flow's gallery/helper button "Generate video generation prompt" with the composer submit button!
          if (/prompt|suggestion|idea|example|helper/i.test(aria + ' ' + txt)) return false;
          return (
            (/\\bgenerate\\b/i.test(aria + ' ' + txt) && !/settings|download|approve|cancel/i.test(aria)) ||
            txt === 'arrow_forward'
          );
        };
        const isSubmitEligible = (b) => {
          if (!visible(b) || isInsideEditor(b)) return false;
          if (!b.disabled) return true;
          if (!allowDisabledWhenEmpty) return false;
          const bScope = b.closest('form, flow-base-prompt-box, [role="dialog"], [data-composer], main') || document;
          const localBox = bScope.querySelector('[role="textbox"][contenteditable="true"]');
          return Boolean(localBox && clean(localBox.innerText || localBox.textContent || '').length === 0);
        };
        let btn = null;
        if (pt) {
          const hit = document.elementFromPoint(pt.x, pt.y);
          const candidate = hit?.closest?.('button') || (hit?.tagName === 'BUTTON' ? hit : null);
          if (!candidate || !visible(candidate) || candidate.disabled || isInsideEditor(candidate) || !isComposerSubmitBtn(candidate)) return null;
          btn = candidate;
        } else {
          const allButtons = Array.from(document.querySelectorAll('button'));
          const exactStartCandidates = allButtons.filter((b) => isExactStartGenerationBtn(b) && isSubmitEligible(b));
          if (exactStartCandidates.length === 1) {
            btn = exactStartCandidates[0];
          } else if (exactStartCandidates.length > 1) {
            return null;
          } else {
            const candidates = allButtons.filter((b) => isComposerSubmitBtn(b) && isSubmitEligible(b));
            // Fail closed if multiple generation buttons exist and no exact click coordinates were provided.
            if (candidates.length !== 1) return null;
            btn = candidates[0];
          }
        }
        if (!btn) return null;
        const bRect = btn.getBoundingClientRect();
        const buttonText = clean(btn.innerText || btn.textContent || '');
        const buttonAriaLabel = clean(btn.getAttribute('aria-label') || '');
        const describedByIds = [
          ...String(btn.getAttribute('aria-describedby') || '').split(/\\s+/),
          ...String(btn.parentElement?.getAttribute?.('aria-describedby') || '').split(/\\s+/),
        ].filter(Boolean);
        const scope = btn.closest('flow-base-prompt-box, form, [role="dialog"], [data-composer], main') || document;
        const selectedParts = [];
        const seenParts = new Set();
        const isModelLabel = (t) => /lower\\s+priority|veo|nano\\s+banana|omni|\\bfast\\b|\\bquality\\b|\\bturbo\\b/i.test(t);
        const pushPart = (raw) => {
          const t = clean(raw);
          if (!t || t.length > 180 || seenParts.has(t)) return;
          if (isModelLabel(t)) {
            seenParts.add(t);
            selectedParts.push(t);
          }
        };
        const settingsTrigger = Array.from(scope.querySelectorAll('button[aria-label]')).find(
          (el) => visible(el) && !isInsideEditor(el) && /^settings trigger$/i.test(clean(el.getAttribute('aria-label') || ''))
        ) || null;
        if (settingsTrigger) {
          const stText = clean(settingsTrigger.innerText || settingsTrigger.textContent || '');
          if (stText && stText.length <= 180 && !seenParts.has(stText) && (isModelLabel(stText) || /\\b(?:image|imagen|video)\\b/i.test(stText))) {
            seenParts.add(stText);
            selectedParts.push(stText);
          }
        }
        for (const el of scope.querySelectorAll('[role="combobox"], [role="option"][aria-selected="true"], [role="radio"][aria-checked="true"], [aria-selected="true"], [aria-pressed="true"], [data-state="checked"], [data-state="active"]')) {
          if (!visible(el) || isInsideEditor(el)) continue;
          pushPart((el.innerText || el.textContent || '') + ' ' + (el.getAttribute?.('aria-label') || ''));
        }
        const hasVisibleAgentSettings = Array.from(scope.querySelectorAll('button[aria-label]')).some(
          (el) => visible(el) && !isInsideEditor(el) && /^agent settings\\b/i.test(clean(el.getAttribute('aria-label') || ''))
        );
        const stRect = settingsTrigger ? settingsTrigger.getBoundingClientRect() : null;
        return {
          buttonText,
          buttonAriaLabel,
          selectedModeText: selectedParts.join(' | '),
          btnCenter: bRect.width >= 4 && bRect.height >= 4 ? { x: bRect.left + bRect.width / 2, y: bRect.top + bRect.height / 2 } : null,
          btnRect: bRect.width >= 4 && bRect.height >= 4 ? rectObj(bRect) : null,
          describedByIds,
          btnDisabled: Boolean(btn.disabled),
          settingsTriggerCenter: stRect && stRect.width >= 4 && stRect.height >= 4 ? { x: stRect.left + stRect.width / 2, y: stRect.top + stRect.height / 2 } : null,
          settingsTriggerRect: stRect && stRect.width >= 4 && stRect.height >= 4 ? rectObj(stRect) : null,
          inAgentModeWithoutPrice: Boolean(hasVisibleAgentSettings && !settingsTrigger),
        };
      })()`);
      if (!rawSnap) {
        return {
          ok: false,
          credits: null,
          reason: 'No se encontró el botón de generación en Flow para comprobar «0 créditos»: se detiene sin generar.',
        };
      }
      const inlineHasCredits =
        extractCreditAmounts(stripFlowBalanceCounters(rawSnap.buttonText)).length > 0 ||
        extractCreditAmounts(stripFlowBalanceCounters(rawSnap.buttonAriaLabel)).length > 0;
      let buttonTooltipText = '';
      let settingsPopupText = '';
      let selectedModeText = rawSnap.selectedModeText;
      const requireLowerPriority = Boolean(opts.requireLowerPriority);
      const clearPreTagJs = (tag: string) =>
        `Array.from(document.querySelectorAll('[data-hm-pre=${JSON.stringify(tag)}]')).forEach((el) => el.removeAttribute('data-hm-pre')); true`;
      // ALWAYS hover an enabled submit button (even if inline text/aria says "0 credits") so a stale 0 can never hide a paid tooltip.
      if (!rawSnap.btnDisabled && rawSnap.btnCenter && rawSnap.btnRect && this.cdp) {
        const preTipTag = `hm-tip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        try {
          await this.evalJson(`(() => {
            ${visibleHelperJs}
            for (const el of document.querySelectorAll('.cdk-overlay-pane, [role="tooltip"], .credit-cost-tooltip, .mdc-tooltip--shown, .mat-mdc-tooltip')) {
              if (visible(el)) el.setAttribute('data-hm-pre', ${JSON.stringify(preTipTag)});
            }
            return true;
          })()`);
          await this.cdp.send(
            'Input.dispatchMouseEvent',
            { type: 'mouseMoved', x: rawSnap.btnCenter.x, y: rawSnap.btnCenter.y, button: 'none', clickCount: 0 },
            this.sessionId
          );
          await this.sleep(450);
          const tip = await this.evalJson<{ text: string }>(`(() => {
            ${visibleHelperJs}
            const preTag = ${JSON.stringify(preTipTag)};
            const descIds = ${JSON.stringify(rawSnap.describedByIds || [])};
            const btnRect = ${JSON.stringify(rawSnap.btnRect)};
            const texts = [];
            for (const el of document.querySelectorAll('[role="tooltip"], .credit-cost-tooltip, .mdc-tooltip--shown, .mat-mdc-tooltip')) {
              if (!visible(el) || isInsideEditor(el)) continue;
              const linkedByAria = Boolean(el.id && descIds.includes(el.id));
              const pane = el.closest?.('.cdk-overlay-pane');
              const isPreExisting = el.getAttribute('data-hm-pre') === preTag || (pane && pane.getAttribute('data-hm-pre') === preTag);
              if (!linkedByAria) {
                if (isPreExisting) continue;
                if (!anchoredNear(rectObj(el.getBoundingClientRect()), btnRect, 240)) continue;
              }
              const t = visibleNonEditorText(el);
              if (t && !texts.includes(t)) texts.push(t);
            }
            return { text: texts.join(' | ').slice(0, 600) };
          })()`);
          buttonTooltipText = String(tip?.text || '').trim();
        } catch {} finally {
          await this.cdp
            .send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1, button: 'none', clickCount: 0 }, this.sessionId)
            .catch(() => {});
          await this.evalJson(clearPreTagJs(preTipTag)).catch(() => {});
        }
      }
      const tooltipHasCredits = extractCreditAmounts(stripFlowBalanceCounters(buttonTooltipText)).length > 0;
      const needsSettingsPopup = shouldOpenFlowSettingsPopup({
        inlineHasCredits,
        tooltipHasCredits,
        requireLowerPriority,
        requireVideoMode: Boolean(opts.requireVideoMode),
        requireImageMode: Boolean(opts.requireImageMode),
        selectedModeText,
      });
      if (needsSettingsPopup && rawSnap.settingsTriggerCenter && this.cdp) {
        {
          const prePopTag = `hm-pop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          let clickedSettings = false;
          try {
            await this.evalJson(`(() => {
              ${visibleHelperJs}
              for (const el of document.querySelectorAll('.cdk-overlay-pane')) {
                if (visible(el)) el.setAttribute('data-hm-pre', ${JSON.stringify(prePopTag)});
              }
              return true;
            })()`);
            await this.nativeClickPoint(rawSnap.settingsTriggerCenter.x, rawSnap.settingsTriggerCenter.y);
            clickedSettings = true;
            await this.sleep(350);
            const pop = await this.evalJson<{ text: string; modelText: string }>(`(() => {
              ${visibleHelperJs}
              const preTag = ${JSON.stringify(prePopTag)};
              const anchorRect = ${JSON.stringify(rawSnap.settingsTriggerRect)};
              const candidates = [];
              for (const el of document.querySelectorAll('.cdk-overlay-pane')) {
                if (!visible(el) || isInsideEditor(el)) continue;
                if (el.getAttribute('data-hm-pre') === preTag) continue;
                if (el.querySelector?.('.flow-model-picker-panel') || el.matches?.('[role="menu"], .flow-model-picker-panel')) continue;
                const hasSettingsCtrl = Boolean(el.querySelector?.('button[aria-label="Select model family"], [role="radio"]'));
                const isNear = anchorRect ? anchoredNear(rectObj(el.getBoundingClientRect()), anchorRect, 480) : false;
                if (!hasSettingsCtrl && !isNear) continue;
                candidates.push({ el, hasSettingsCtrl });
              }
              const preferred = candidates.filter((c) => c.hasSettingsCtrl);
              const chosen = preferred.length > 0 ? preferred : candidates;
              const texts = [];
              const modelTexts = [];
              for (const { el } of chosen) {
                const t = visibleNonEditorText(el);
                if (t && !texts.includes(t)) texts.push(t);
                const fam = el.querySelector?.('button[aria-label="Select model family"]');
                if (fam && visible(fam) && !isInsideEditor(fam)) {
                  const ft = visibleNonEditorText(fam);
                  if (ft && !modelTexts.includes(ft)) modelTexts.push(ft);
                }
              }
              return { text: texts.join(' | ').slice(0, 600), modelText: modelTexts.join(' | ').slice(0, 180) };
            })()`);
            settingsPopupText = String(pop?.text || '').trim();
            if (pop?.modelText && !selectedModeText.includes(pop.modelText)) {
              selectedModeText = selectedModeText ? `${selectedModeText} | ${pop.modelText}` : pop.modelText;
            }
          } finally {
            if (clickedSettings) {
              for (let attempt = 0; attempt < 2; attempt++) {
                await this.cdp
                  .send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, this.sessionId)
                  .catch(() => {});
                await this.cdp
                  .send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, this.sessionId)
                  .catch(() => {});
                await this.sleep(200);
                const stillOpen = await this.evalJson<boolean>(
                  `Array.from(document.querySelectorAll('.cdk-overlay-pane')).some((el) => { const r = el.getBoundingClientRect(); return el.getAttribute('data-hm-pre') !== ${JSON.stringify(prePopTag)} && r.width >= 4 && r.height >= 4 && !el.querySelector?.('[role="tooltip"], .credit-cost-tooltip, .mdc-tooltip--shown'); })`
                ).catch(() => false);
                if (!stillOpen) break;
              }
            }
            await this.evalJson(clearPreTagJs(prePopTag)).catch(() => {});
          }
        }
      }
      return verifyFlowCreditsBudgetSnapshot(
        {
          buttonText: rawSnap.buttonText,
          buttonAriaLabel: rawSnap.buttonAriaLabel,
          selectedModeText,
          buttonTooltipText,
          settingsPopupText,
          inAgentModeWithoutPrice: rawSnap.inAgentModeWithoutPrice,
          requireLowerPriority,
          requireVideoMode: Boolean(opts.requireVideoMode),
          requireImageMode: Boolean(opts.requireImageMode),
        },
        { maxCredits: opts.maxCredits ?? 0 }
      );
    } catch (e: any) {
      return {
        ok: false,
        credits: null,
        reason: `No se pudo leer el costo en pantalla de Flow (${String(e?.message || e).slice(0, 120)}): se detiene sin generar.`,
      };
    }
  }
}

/** Pure helpers for building Flow Agent prompts & closed batches of up to 10 (exported for unit tests). */
export const FLOW_BATCH_MAX_SIZE = 10;

export function chunkFlowBatch<T>(items: T[], maxBatchSize = FLOW_BATCH_MAX_SIZE): T[][] {
  const size = Math.max(1, Math.min(FLOW_BATCH_MAX_SIZE, Math.floor(maxBatchSize || FLOW_BATCH_MAX_SIZE)));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function flowInitialImageName(clipNumber: number, aspect: '16:9' | '9:16', isStaticBroll: boolean): string {
  const suffix = aspect === '9:16' ? '9_16' : '16_9';
  return `${isStaticBroll ? 'Broll' : 'Inicial'}_${clipNumber}_create_an_image_in_${suffix}`;
}

export function flowVideoClipName(clipNumber: number, aspect: '16:9' | '9:16'): string {
  const suffix = aspect === '9:16' ? '9_16' : '16_9';
  return `Clip_${clipNumber}_generate_a_video_in_${suffix}`;
}

/** A V2 «portal» scene has two still plates in Flow (A: this side, B: beyond) and no video. */
export function flowPortalPlateName(clipNumber: number, aspect: '16:9' | '9:16', plate: 'A' | 'B'): string {
  const suffix = aspect === '9:16' ? '9_16' : '16_9';
  return `Placa${plate}_${clipNumber}_create_an_image_in_${suffix}`;
}

/** The order for the plates of some portal scenes: pictures only, one per plate, each under its exact name. */
export function buildFlowPortalPlatesBatchPrompt(
  plates: Array<{ clipNumber: number; plate: 'A' | 'B'; prompt: string; sheets?: PictureSheet[] }>,
  aspect: '16:9' | '9:16'
): string {
  const names = plates.map((p) => flowPortalPlateName(p.clipNumber, aspect, p.plate));
  const header = [
    'Act as a historian and documentary director of photography.',
    `Use Nano Banana 3 (${aspect === '9:16' ? '9:16 vertical' : '16:9 horizontal'}, 1 image per prompt, 0 credits) to generate ALL ${plates.length} of these still plates.`,
    'They are pairs: plate A is the near side of a glass, mirror, eye, water surface or opening, centred in the frame, and plate B is the scene just beyond it, with the same focal perspective and coherent lighting.',
    'Reuse the exact @Reference sheets already in this project whenever a prompt cites an @Tag.',
    ...sheetsRule(plates),
    `Mandatory: rename every generated image strictly to its exact name (${names.join(', ')}).`,
    'Do NOT generate any video clips in this turn — ONLY generate the images.',
  ].join('\n');
  const body = plates
    .map((p) => {
      const name = flowPortalPlateName(p.clipNumber, aspect, p.plate);
      const cleanPrompt = String(p.prompt || '')
        .replace(/fix\s+the\s+name\s+to\s+[^\n]+$/i, '')
        .trim();
      return `Image ${p.clipNumber}${p.plate} ${sheetsLabel(p.sheets)}[Image Name: ${name}]: ${cleanPrompt} [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to ${name}`;
    })
    .join('\n\n');
  return `${header}\n\n${body}`;
}

export function buildFlowRefsBatchPrompt(
  refs: Array<{ tag: string; prompt: string; category?: string }>,
  aspect: '16:9' | '9:16'
): string {
  const tags = refs.map((r) => r.tag).join(', ');
  // CINEMA_DIRECTION_V2: a «hero environment» (@Hero_…) is ONE master frame, not a 6-view sheet. A batch without any
  // (every documentary before V2) gets the same order as always.
  const isSingleFrame = (r: { category?: string }) => String(r.category || '') === 'entorno_hero';
  const anySingleFrame = refs.some(isSingleFrame);
  const header = [
    'Act as a historian and documentary director of photography.',
    `Use Nano Banana 3 (${aspect === '9:16' ? '9:16 vertical' : '16:9 horizontal'}, 1 image per prompt, 0 credits) to generate ALL ${refs.length} of these reference model images.`,
    anySingleFrame
      ? `Every image MUST contain all 6 views inside a single ${aspect} image (6-view reference sheet in a 3x2 grid with 100% visual continuity), EXCEPT the ones marked [SINGLE FRAME — NOT A GRID]: each of those is ONE single uncropped ${aspect} master frame of a place or vessel, never a grid and never several views.`
      : `Every image MUST contain all 6 views inside a single ${aspect} image (6-view reference sheet in a 3x2 grid with 100% visual continuity).`,
    `Mandatory: rename every generated image strictly to the exact @identifier with underscores specified in each prompt (${tags}).`,
    `Generate ALL ${refs.length} images in this turn without skipping any.`,
  ].join('\n');
  const body = refs
    .map((r) => `Image ${r.tag} [Image Name: ${r.tag}]${isSingleFrame(r) ? ' [SINGLE FRAME — NOT A GRID]' : ''}: ${r.prompt}`)
    .join('\n\n');
  return `${header}\n\n${body}`;
}

export function buildFlowInitialImagesBatchPrompt(
  clips: Array<{ clipNumber: number; imagePrompt: string; isStaticBroll?: boolean; sheets?: PictureSheet[] }>,
  aspect: '16:9' | '9:16'
): string {
  const names = clips.map((c) => flowInitialImageName(c.clipNumber, aspect, Boolean(c.isStaticBroll)));
  const header = [
    'Act as a historian and documentary director of photography.',
    `Use Nano Banana 3 (${aspect === '9:16' ? '9:16 vertical' : '16:9 horizontal'}, 1 image per prompt, 0 credits) to generate ALL ${clips.length} of these starting-frame / B-roll images.`,
    'Reuse the exact @Reference sheets already in this project whenever a prompt cites an @Tag.',
    ...sheetsRule(clips),
    `Mandatory: rename every generated image strictly to its exact name (${names.join(', ')}).`,
    'Do NOT generate any video clips in this turn — ONLY generate the images.',
  ].join('\n');
  const body = clips
    .map((c) => {
      const name = flowInitialImageName(c.clipNumber, aspect, Boolean(c.isStaticBroll));
      const cleanPrompt = String(c.imagePrompt || '')
        .replace(/fix\s+the\s+name\s+to\s+[^\n]+$/i, '')
        .trim();
      const brollMarker = c.isStaticBroll ? ' [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]' : '';
      return `Image ${c.clipNumber} ${sheetsLabel(c.sheets)}[Image Name: ${name}]: ${cleanPrompt}${brollMarker} fix the name to ${name}`;
    })
    .join('\n\n');
  return `${header}\n\n${body}`;
}

export function buildFlowVideosBatchPrompt(
  clips: Array<{ clipNumber: number; videoPrompt: string; durationSec: number }>,
  model: 'OMNI_1_1_FLASH' | 'VEO_3_1_LITE_LOWER_PRIORITY',
  aspect: '16:9' | '9:16'
): string {
  const modelLabel = model === 'OMNI_1_1_FLASH' ? 'Omni 1.2 Flash' : 'Veo 3.1 - Lite [Lower Priority]';
  const costNote = model === 'OMNI_1_1_FLASH' ? '' : ' (0 credits)';
  const names = clips.map((c) => flowVideoClipName(c.clipNumber, aspect));
  const header = [
    `Generate ALL ${clips.length} of these ${aspect} video clips using ${modelLabel}${costNote}.`,
    'For each clip, use its matching @Inicial_N starting-frame image already in this project as the exact first frame.',
    `Mandatory: rename every generated video strictly to its exact name (${names.join(', ')}).`,
    'Follow each clip prompt strictly (single continuous shot OR exact two-shot hard cut when specified in that clip prompt). No text, no spoken voice, no human speech, no music.',
  ].join('\n');
  const body = clips
    .map((c) => {
      const initName = flowInitialImageName(c.clipNumber, aspect, false);
      const vidName = flowVideoClipName(c.clipNumber, aspect);
      const cleanPrompt = String(c.videoPrompt || '')
        .replace(/fix\s+the\s+name\s+to\s+[^\n]+$/i, '')
        .trim();
      return `Clip ${c.clipNumber} [Starting Frame: @${initName}] [Model: ${modelLabel}] [Duration: ${c.durationSec}s] [Video Name: ${vidName}]: ${cleanPrompt} fix the name to ${vidName}`;
    })
    .join('\n\n');
  return `${header}\n\n${body}`;
}

/** The line that takes out of the project what it has under some names: two things with one name are never told apart. */
export const flowDeleteFirst = (names: string[]): string =>
  `First, permanently delete (move to trash) these defective/old items from this project so there are ZERO duplicates or confusion: ${names.join(', ')}.`;

/** Builds a delete-and-redo prompt instructing the Flow Agent to delete the old defective copy first. */
export function buildFlowDeleteAndRedoPrompt(
  items: Array<{ oldName: string; kind: 'ref' | 'image' | 'video'; fixReason: string; prompt: string; modelLabel: string; startingFrame?: string; endingFrame?: string; durationSec?: number; sheets?: PictureSheet[] }>,
  aspect: '16:9' | '9:16'
): string {
  const header = [
    flowDeleteFirst(items.map((x) => x.oldName)),
    `Then immediately regenerate ALL ${items.length} replacement item(s) in ${aspect} with the fixes noted below, renaming each new item strictly to its exact original name.`,
    ...sheetsRule(items),
  ].join('\n');
  const body = items
    .map((x) => {
      const fixLine = x.fixReason ? `CRITICAL FIX REQUIRED (failed previous visual check): ${x.fixReason}. ` : '';
      const frameLine = !x.startingFrame
        ? ''
        : x.endingFrame
          ? `[First Frame: @${x.startingFrame}] [Last Frame: @${x.endingFrame}] `
          : `[Starting Frame: @${x.startingFrame}] `;
      const durLine = x.durationSec ? `[Duration: ${x.durationSec}s] ` : '';
      const cleanPrompt = String(x.prompt || '')
        .replace(/fix\s+the\s+name\s+to\s+[^\n]+$/i, '')
        .trim();
      return `REDO ${x.oldName} [Model: ${x.modelLabel}] ${sheetsLabel(x.sheets)}${frameLine}${durLine}: ${fixLine}${cleanPrompt} fix the name to ${x.oldName}`;
    })
    .join('\n\n');
  return `${header}\n\n${body}`;
}
