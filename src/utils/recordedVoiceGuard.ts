// Recorded narration guard. Once a documentary has its narration recorded, three things belong to that
// recording and must stay together: the script that was read, the timeline cut from the audio, and the
// subtitles. Copies of a documentary are merged field by field (the voice is "sticky": any copy that has it
// brings it back), so a copy that never saw the recording could keep its older script and its ESTIMATED
// timeline next to the real voice. That happened on Video 33 (12/04/2026): the Stage 6 order went out with a
// 30:11 estimated timeline while the recorded voice ran 32:47, and Gemini wrote 226 scenes for 245 clips.
// These helpers are shared by the page (merge between copies, Stage 6 order) and the server (every write).

type AnyDoc = Record<string, any> | null | undefined;

const SILENT_ROW_RE = /^\[SIN\s+VOZ\s+NARRATIVA/i;

/** promptConfig key: when the script was last written on purpose (typed, or a new Stage 4 answer). */
export const VOICEOVER_SCRIPT_EDITED_AT_KEY = 'VOICEOVER_SCRIPT_EDITED_AT';

/** The documentary's recorded narration (its first track), or null while there is none. */
export function recordedLeadTrack(doc: AnyDoc): Record<string, any> | null {
  const track = Array.isArray(doc?.audioTracks) ? doc!.audioTracks[0] : null;
  if (!track) return null;
  const url = String(track.audioUrl || '').trim();
  if (!url || url.startsWith('blob:')) return null;
  return Number(track.duration) > 2 ? track : null;
}

function spokenWords(text: unknown): string[] {
  return String(text || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * True when the script is the text the recorded voice reads (small touch-ups allowed), false when it is
 * another text, null when it cannot be told (no recording, or the recording carries no text).
 */
export function scriptMatchesRecordedVoice(doc: AnyDoc, track?: Record<string, any> | null): boolean | null {
  const lead = track === undefined ? recordedLeadTrack(doc) : track;
  if (!lead) return null;
  const voiceWords = spokenWords(lead.text);
  const scriptWords = spokenWords(doc?.voiceoverScript);
  if (voiceWords.length < 50 || scriptWords.length === 0) return null;
  const counts = new Map<string, number>();
  for (const w of voiceWords) counts.set(w, (counts.get(w) || 0) + 1);
  for (const w of scriptWords) counts.set(w, (counts.get(w) || 0) - 1);
  let differing = 0;
  for (const n of counts.values()) differing += Math.abs(n);
  return differing / Math.max(voiceWords.length, scriptWords.length) <= 0.03;
}

/** Seconds of narration the timeline holds (its rows without the silent Intro / Clip 1 / Outro rows). */
export function timelineNarrationSeconds(sentences: unknown): number {
  if (!Array.isArray(sentences)) return 0;
  let total = 0;
  for (const s of sentences) {
    if (!s || SILENT_ROW_RE.test(String(s.text || '').trim())) continue;
    const len = Number(s.end) - Number(s.start);
    if (len > 0) total += len;
  }
  return total;
}

/**
 * True when the timeline lasts what the recorded voice lasts, false when it does not (an estimate made
 * before recording, or the timeline of another recording), null when there is no recording or no timeline.
 */
export function timelineMatchesRecordedVoice(doc: AnyDoc, track?: Record<string, any> | null): boolean | null {
  const lead = track === undefined ? recordedLeadTrack(doc) : track;
  if (!lead) return null;
  const narrationSec = timelineNarrationSeconds(doc?.timelineSentences);
  if (narrationSec <= 0) return null;
  const voiceSec = Number(lead.duration) || 0;
  return Math.abs(narrationSec - voiceSec) <= Math.max(12, voiceSec * 0.015);
}

function trackFileName(track: Record<string, any> | null): string {
  return String(track?.audioUrl || '')
    .split(/[?#]/)[0]
    .split('/')
    .pop()!
    .toLowerCase();
}

function isSameRecording(a: Record<string, any> | null, b: Record<string, any> | null): boolean {
  if (!a || !b) return false;
  if (Math.abs((Number(a.duration) || 0) - (Number(b.duration) || 0)) > 1) return false;
  return (a.id && a.id === b.id) || (trackFileName(a) !== '' && trackFileName(a) === trackFileName(b));
}

/**
 * `candidate` is the copy about to be kept (it already carries the recorded voice); `reference` is the other
 * copy of the same documentary (the one on disk, or the one that lost the merge). Returns the fields the
 * candidate must take from the reference so that script, timeline and subtitles are the ones of the recorded
 * voice, or null when the candidate is fine or the reference is no better.
 * A script written on purpose after the recording (VOICEOVER_SCRIPT_EDITED_AT later than the track) is kept.
 */
export function fieldsOwnedByRecordedVoice(candidate: AnyDoc, reference: AnyDoc): Record<string, any> | null {
  const lead = recordedLeadTrack(candidate);
  if (!lead || !reference) return null;
  if (!isSameRecording(lead, recordedLeadTrack(reference))) return null;

  const patch: Record<string, any> = {};
  const recordedAt = Date.parse(String(lead.createdAt || '')) || 0;
  const editedAt = Number(candidate?.promptConfig?.[VOICEOVER_SCRIPT_EDITED_AT_KEY]) || 0;
  const scriptEditedOnPurpose = editedAt > 0 && recordedAt > 0 && editedAt > recordedAt;
  const scriptTakenBack =
    !scriptEditedOnPurpose &&
    scriptMatchesRecordedVoice(candidate, lead) === false &&
    scriptMatchesRecordedVoice(reference, lead) === true;
  if (scriptTakenBack) patch.voiceoverScript = reference!.voiceoverScript;

  const candidateTimelineOk = timelineMatchesRecordedVoice(candidate, lead);
  if (
    (scriptTakenBack || candidateTimelineOk === false) &&
    !scriptEditedOnPurpose &&
    timelineMatchesRecordedVoice(reference, lead) === true
  ) {
    patch.timelineSentences = reference!.timelineSentences;
    patch.timelineFormattedText = reference!.timelineFormattedText || '';
    const referenceSrt = String(reference!.correctedSrt || '').trim();
    if (referenceSrt && (scriptTakenBack || !String(candidate?.correctedSrt || '').trim())) {
      patch.correctedSrt = reference!.correctedSrt;
    }
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * True when the documentary's timeline has to be cut again from its recorded voice: the script is the one
 * that was recorded, but the timeline lasts something else. Locked documentaries are never recalculated.
 */
export function timelineNeedsRebuildFromVoice(doc: AnyDoc): boolean {
  if (!doc || doc.promptConfig?.PRODUCTION_LOCKED === 'YES') return false;
  const lead = recordedLeadTrack(doc);
  if (!lead) return false;
  return scriptMatchesRecordedVoice(doc, lead) === true && timelineMatchesRecordedVoice(doc, lead) === false;
}
