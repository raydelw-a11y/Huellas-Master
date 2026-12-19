/**
 * When the Mac may start a new preview copy of a clip (the editor's 720p/540p copies).
 *
 * An export encodes with the same video engine (VideoToolbox) as the copies: two copies beside an 8K export left
 * it almost stopped for 10 minutes (12/19/2026, Video 35, load 442). While one runs, or the Mac is busy, the copies
 * wait in their queue and start again on their own when it is free.
 */
export type PreviewProxyHold = '' | 'paused' | 'export' | 'viral-export' | 'load';

export function previewProxyHoldReasonFor(s: {
  pausedByHand: boolean;
  exportRunning: boolean;
  viralExportRunning: boolean;
  load: number;
  maxLoad: number;
}): PreviewProxyHold {
  if (s.pausedByHand) return 'paused';
  if (s.exportRunning) return 'export';
  if (s.viralExportRunning) return 'viral-export';
  if (Number.isFinite(s.load) && s.load > s.maxLoad) return 'load';
  return '';
}
