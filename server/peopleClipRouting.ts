import { resolveClipFlowVideoEngine, type FlowProjectEngineMode } from '../src/utils/smartParsers';
import { isFramePairClip } from '../src/utils/cameraTurns';
import type { ReferenceAsset } from '../src/types';
import { FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO } from './flowCdpDriver';

export type VideoRouteDecision = 'VIDS' | 'FLOW_OMNI' | 'FLOW_LOWER';

export interface PaidAttemptReservation {
  clipKey: string;
  clipNumber: number;
  mediaName: string;
  projectUrl: string;
  attempt: number;
  at: number;
  /** True once a download attempt returned identical bytes to the replaced video (do not loop re-downloading it). */
  skipRecovery?: boolean;
}

export type PaidReservationEvent =
  | { kind: 'proven_unsent' }
  | { kind: 'saved_to_disk' }
  | { kind: 'uncertain_or_failed' };

export interface PaidReservationMutableState {
  paidAttemptReservation?: PaidAttemptReservation;
  flowPaidFailed?: boolean;
  peopleFailedAttempts?: number;
}

/**
 * Single policy gate for paid Flow Omni reservations (Skeptic R2 #2):
 * A reservation is cleared ONLY in TWO cases:
 *  1) `proven_unsent`: proof the order was NOT sent to Flow (`!res.ok && res.sent !== true`).
 *  2) `saved_to_disk`: video downloaded and saved into `05_Clips_Video/`.
 * Every uncertain/failed outcome keeps the reservation, marks `flowPaidFailed = true`,
 * and records >= 3 failed attempts so this clip never pays again automatically.
 */
export function applyPaidReservationPolicy(
  state: PaidReservationMutableState,
  event: PaidReservationEvent
): void {
  if (event.kind === 'proven_unsent' || event.kind === 'saved_to_disk') {
    state.paidAttemptReservation = undefined;
    return;
  }
  const minAttempt = Math.max(3, Number(state.paidAttemptReservation?.attempt) || 3);
  state.flowPaidFailed = true;
  state.peopleFailedAttempts = Math.max(Number(state.peopleFailedAttempts) || 0, minAttempt);
}

export interface PeopleClipRouteInput {
  clip: {
    id?: string;
    imagePrompt?: string;
    videoPrompt?: string;
    visualExplanation?: string;
    flowClipEngine?: 'OMNI_1_1_FLASH' | 'VEO_3_1_LITE_LOWER_PRIORITY';
    isStaticBroll?: boolean;
    endImagePrompt?: string;
  };
  docFlowVideoEngine?: FlowProjectEngineMode;
  references?: ReferenceAsset[];
  /** Total prior failed attempts for this clip (original + failed fixes, across Vids and Flow). */
  peopleFailedAttempts?: number;
  /** True once a paid Flow Omni 1.2 Flash attempt already failed for this clip (never pays twice). */
  flowPaidFailed?: boolean;
  /** True when a prior paid Flow Omni order was reserved before send and never resolved (never repays automatically). */
  hasUnresolvedPaidReservation?: boolean;
}

export interface PeopleClipRouteResult {
  route: VideoRouteDecision;
  isPeopleClip: boolean;
  /** 1-indexed next attempt number based on prior failed attempts. */
  attemptNumber: number;
  /** 0 for free routes (Vids / Veo Lower Priority); 24 for Flow Omni 1.2 Flash (attempt 3 only). */
  maxCreditsPerVideo: number;
}

/**
 * Pure routing rule for automatic clip generation (12/27/2026):
 * - Non-people clips (and static B-Rolls / 2-frame camera turns) -> Flow Veo 3.1 - Lite [Lower Priority] (0 cr).
 * - People clips: attempts 1 and 2 -> Google Vids (0 cr); attempt 3 ONLY -> Flow Omni 1.2 Flash (<= 24 cr);
 *   attempt 4+ or any clip that already failed in Flow paid -> back to Google Vids (0 cr, never pays twice).
 */
export function decideClipVideoRoute(input: PeopleClipRouteInput): PeopleClipRouteResult {
  const failed = Math.max(0, Math.floor(Number(input.peopleFailedAttempts) || 0));
  const attemptNumber = failed + 1;
  if (input.clip?.isStaticBroll || isFramePairClip(input.clip)) {
    return {
      route: 'FLOW_LOWER',
      isPeopleClip: false,
      attemptNumber,
      maxCreditsPerVideo: 0,
    };
  }
  const resolved = resolveClipFlowVideoEngine(
    input.clip || {},
    input.docFlowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER',
    input.references
  );

  if (resolved !== 'OMNI_1_1_FLASH') {
    return {
      route: 'FLOW_LOWER',
      isPeopleClip: false,
      attemptNumber,
      maxCreditsPerVideo: 0,
    };
  }

  const hasStableClipId = Boolean(String(input.clip?.id || '').trim());
  if (!hasStableClipId || input.flowPaidFailed || input.hasUnresolvedPaidReservation || failed < 2 || failed >= 3) {
    return {
      route: 'VIDS',
      isPeopleClip: true,
      attemptNumber,
      maxCreditsPerVideo: 0,
    };
  }

  return {
    route: 'FLOW_OMNI',
    isPeopleClip: true,
    attemptNumber: 3,
    maxCreditsPerVideo: FLOW_OMNI_EXPECTED_CREDITS_PER_VIDEO,
  };
}
