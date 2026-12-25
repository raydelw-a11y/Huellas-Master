// Special scenes by the minute (asked by the user, 12/24/2026: «Portal y giro de cámara hay que poner por cantidad de
// minutos», one of each every 8 minutes, and later «super acercamientos a objetos», also one every 8): how many a
// documentary carries, and in which stretch of it each one goes.
//
// Every kind has its own setting in promptConfig, the minutes from one scene to the next, as the static B-Roll has. New
// documentaries are born with it; an older one only gets it when the user picks a value, and without it its quotas, its
// order and its audit stay exactly as they were (sceneQuotasOf in shotCatalogue.ts).
//
// Used by the page (selectors, order and audit of Etapa 6) and by the server (new documentaries).
import {
  CAMERA_TURNS_SINCE,
  CAMERA_TURN_KINDS,
  CAMERA_TURN_LABELS,
  CAMERA_TURN_LABELS_PLURAL,
  CAMERA_TURN_MIN_DOC_SEC,
  type CameraTurnKind,
} from './cameraTurns';

/**
 * promptConfig key: minutes between portal scenes (the one of the camera turns is CAMERA_TURNS_INTERVAL_KEY, and the one
 * of the super close-ups CLOSE_UPS_INTERVAL_KEY).
 */
export const PORTALS_INTERVAL_KEY = 'PORTALES_INTERVALO_MIN';
export const SCENE_INTERVAL_DEFAULT_MIN = '8';
/** «Solo el mínimo»: none by the minute, only the ones no documentary goes without. */
export const SCENE_INTERVAL_MINIMUM = 'MINIMO';
/** What the selectors offer, in their order. */
export const SCENE_INTERVAL_OPTIONS = ['5', '8', '10', '12', '15', SCENE_INTERVAL_MINIMUM];

type PromptConfigLike = Record<string, any> | null | undefined;

/** Minutes between two scenes of a kind: null in a documentary without the setting, Infinity for «solo el mínimo». */
export function sceneIntervalMin(promptConfig: PromptConfigLike, key: string): number | null {
  const raw = String(promptConfig?.[key] ?? '').trim().toUpperCase();
  if (!raw) return null;
  const minutes = parseFloat(raw);
  if (raw === SCENE_INTERVAL_MINIMUM || raw === 'OFF' || minutes <= 0) return Infinity;
  return Math.max(1, minutes || Number(SCENE_INTERVAL_DEFAULT_MIN));
}

/**
 * What the selector of a kind shows: its value as it works, also when it is one that the list does not have. '' is «como
 * hasta ahora», no setting: a documentary from before them always has that way back, whatever was picked in it.
 */
export function sceneIntervalChoices(
  doc: { createdAt?: string; promptConfig?: PromptConfigLike } | null | undefined,
  key: string
): { value: string; options: string[] } {
  const minutes = sceneIntervalMin(doc?.promptConfig, key);
  const value = minutes === null ? '' : minutes === Infinity ? SCENE_INTERVAL_MINIMUM : String(minutes);
  const isOlder = !(Date.parse(String(doc?.createdAt || '')) >= Date.parse(CAMERA_TURNS_SINCE));
  const options = !value || SCENE_INTERVAL_OPTIONS.includes(value) ? SCENE_INTERVAL_OPTIONS : [value, ...SCENE_INTERVAL_OPTIONS];
  return { value, options: isOlder || !value ? ['', ...options] : options };
}

/** One scene every `everyMin` minutes, never fewer than `minimum`; none in a documentary under two minutes. */
export function quotaByMinutes(totalDocSec: number, everyMin: number, minimum: number): number {
  if (!Number.isFinite(totalDocSec) || totalDocSec < CAMERA_TURN_MIN_DOC_SEC) return 0;
  return Math.max(minimum, Math.round(totalDocSec / 60 / everyMin));
}

/** So many camera turns shared equally among the three kinds; the odd ones go to QUARTER first, then to HALF. */
export function turnsByKind(turns: number): Record<CameraTurnKind, number> {
  const share = { QUARTER: 0, HALF: 0, FULL: 0 };
  for (let i = 0; i < turns; i++) share[CAMERA_TURN_KINDS[i % CAMERA_TURN_KINDS.length]]++;
  return share;
}

/** «2 cuartos de vuelta, 1 media vuelta, 1 vuelta completa», for the page. */
export function turnsInWords(turns: number): string {
  const share = turnsByKind(turns);
  return CAMERA_TURN_KINDS.map((k) => `${share[k]} ${share[k] === 1 ? CAMERA_TURN_LABELS[k] : CAMERA_TURN_LABELS_PLURAL[k]}`).join(', ');
}

export type SpecialSceneKind = CameraTurnKind | 'PORTAL' | 'CLOSE_UP';

/** One of these scenes of a documentary, and the clips (both included) among which Gemini chooses which one it is. */
export interface PlannedScene {
  kind: SpecialSceneKind;
  /** «turn 2 of 6»: its number among the turns, the portals or the super close-ups of the whole documentary */
  n: number;
  of: number;
  from: number;
  to: number;
}

/**
 * From the start of one special scene to the start of the next, this many clips at least: a minute, in clips of 8 seconds.
 * Two of them one right after the other (a turn, and 16 seconds later a super close-up) look like a trick shown twice.
 */
export const SCENES_APART_CLIPS = 8;

/**
 * Gives each scene its own stretch of the documentary, in the order they come and all of the same length, and takes off
 * the end of each one the clips that are less than a minute before the next stretch (never more than half of it: in a
 * short documentary there is not a minute for each). Whichever scenes Gemini chooses inside them, two special ones are
 * never consecutive, and wherever there is room they are a minute apart.
 * `freeClips` are the clips that may be one, in order; the scenes that do not fit are left out.
 */
function spreadScenes(scenes: Array<Pick<PlannedScene, 'kind' | 'n' | 'of'>>, freeClips: number[]): PlannedScene[] {
  let last = -1;
  const apart = freeClips.filter((clip) => {
    if (clip - last < 2) return false;
    last = clip;
    return true;
  });
  const fit = scenes.slice(0, apart.length);
  const first = (i: number) => Math.floor((i * apart.length) / fit.length);
  return fit.map((s, i) => {
    const from = apart[first(i)];
    let end = first(i + 1) - 1;
    if (i + 1 < fit.length) {
      const next = apart[first(i + 1)];
      const gap = Math.min(SCENES_APART_CLIPS, Math.floor((next - from) / 2));
      while (apart[end] > from && next - apart[end] < gap) end--;
    }
    return { kind: s.kind, n: s.n, of: s.of, from, to: apart[end] };
  });
}

/**
 * The plan of a whole documentary: turns, portals and super close-ups evenly spread, each kind by its own count, so that
 * they alternate.
 */
export function planScenes(quotas: { portals: number; turns: number; closeUps?: number }, freeClips: number[]): PlannedScene[] {
  const turns = Array.from({ length: quotas.turns }, (_, i) => ({
    kind: CAMERA_TURN_KINDS[i % CAMERA_TURN_KINDS.length] as SpecialSceneKind,
    n: i + 1,
    of: quotas.turns,
  }));
  const portals = Array.from({ length: quotas.portals }, (_, i) => ({ kind: 'PORTAL' as SpecialSceneKind, n: i + 1, of: quotas.portals }));
  const many = quotas.closeUps || 0;
  const closeUps = Array.from({ length: many }, (_, i) => ({ kind: 'CLOSE_UP' as SpecialSceneKind, n: i + 1, of: many }));
  const height = (s: { n: number; of: number }) => (s.n - 0.5) / s.of;
  return spreadScenes([...turns, ...portals, ...closeUps].sort((a, b) => height(a) - height(b)), freeClips);
}

/** What is left of a plan once `placed` are in: they count one by one, for a kind may be there more than once. */
export function pendingScenes(plan: PlannedScene[], placed: SpecialSceneKind[]): PlannedScene[] {
  const done = [...placed];
  return plan.filter((s) => {
    const at = done.indexOf(s.kind);
    if (at >= 0) done.splice(at, 1);
    return at < 0;
  });
}

/**
 * The pending scenes that go in a batch, each inside its own stretch. One whose stretch is split between two batches goes
 * where the middle of it is, so the last batch takes everything left. When a stretch is already behind (its scene had to
 * be there and is not), the scenes of this batch are spread over it again.
 */
export function scenesForBatch(pending: PlannedScene[], freeClips: number[], batchEndClip: number): PlannedScene[] {
  const due = pending.filter((s) => (s.from + s.to) / 2 <= batchEndClip);
  const inside = due.map((s) => {
    const own = freeClips.filter((clip) => clip >= s.from && clip <= s.to);
    return { ...s, from: own[0], to: own[own.length - 1] };
  });
  return inside.every((s) => s.from > 0) ? inside : spreadScenes(due, freeClips);
}
