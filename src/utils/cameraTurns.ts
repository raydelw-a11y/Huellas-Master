// Scenes where the camera goes around someone or something (12/24/2026, asked by the user: every documentary has at
// least one portal, one quarter turn, one half turn and one full turn).
//
// Tried in Google Flow that day: with only the starting picture the camera barely moved and the man turned round by
// himself; with a starting AND an ending picture the quarter and the half turn came out clean with the free model. So a
// turn is always a scene with `endImagePrompt` («Image NN_END»), and its kind is read from the words of its own video
// prompt, not from a new field: a tab that was not reloaded would drop a field it does not know, and a turn written by
// hand works the same.
//
// Used by the page (what is asked to Gemini, the Stage 6 audit) and by the server (server/turnScenes.ts). No imports.

export const CAMERA_TURN_KINDS = ['QUARTER', 'HALF', 'FULL'] as const;
export type CameraTurnKind = (typeof CAMERA_TURN_KINDS)[number];

export const CAMERA_TURN_LABELS: Record<CameraTurnKind, string> = {
  QUARTER: 'cuarto de vuelta',
  HALF: 'media vuelta',
  FULL: 'vuelta completa',
};

/** Documentaries shorter than this carry no compulsory turns (nor portals). */
export const CAMERA_TURN_MIN_DOC_SEC = 120;

export function getCameraTurnQuota(totalDocSec: number): number {
  return Number.isFinite(totalDocSec) && totalDocSec >= CAMERA_TURN_MIN_DOC_SEC ? CAMERA_TURN_KINDS.length : 0;
}

// the words that say the camera goes round, near a measure of how much
const GOES_ROUND_RE = /\b(?:orbit\w*|arc(?:s|ing)?|circl\w+|revolv\w+|goes? (?:a)?round|travels? (?:a)?round|moves? (?:a)?round|camera turn)\b/i;
const FULL_RE = /\b360\s*(?:°|-?\s*degrees?\b)|\b(?:full|complete|whole|entire)[ -](?:circle|turn|orbit|revolution)\b/i;
const HALF_RE = /\b180\s*(?:°|-?\s*degrees?\b)|\bhalf[ -](?:of )?(?:an? |the )?(?:circle|turn|orbit|revolution)\b|\bsemi-?circle\b/i;
const QUARTER_RE = /\b90\s*(?:°|-?\s*degrees?\b)|\bquarter[ -](?:of )?(?:an? |the )?(?:circle|turn|orbit|revolution)\b/i;

/** How much the camera goes round in a video prompt, or '' when it does not say so. */
export function cameraTurnOfText(videoPrompt: string | undefined | null): CameraTurnKind | '' {
  const text = String(videoPrompt || '');
  if (!GOES_ROUND_RE.test(text)) return '';
  if (FULL_RE.test(text)) return 'FULL';
  if (HALF_RE.test(text)) return 'HALF';
  if (QUARTER_RE.test(text)) return 'QUARTER';
  return '';
}

type PairClipLike = {
  imagePrompt?: string;
  videoPrompt?: string;
  endImagePrompt?: string;
  isStaticBroll?: boolean;
  vfxEngine?: string;
  portalType?: string;
};

/**
 * A scene Flow makes between a starting and an ending picture: it has both prompts and a video prompt. A «portal» also
 * has two pictures but no video, and a still B-Roll has no video at all.
 */
export function isFramePairClip(clip: PairClipLike | null | undefined): boolean {
  if (!clip || clip.isStaticBroll) return false;
  if (String(clip.vfxEngine || '').trim().toUpperCase() === 'LAB2_BLENDER' || String(clip.portalType || '').trim()) return false;
  const enough = (s: string | undefined) => String(s || '').trim().length > 20;
  return enough(clip.imagePrompt) && enough(clip.endImagePrompt) && enough(clip.videoPrompt);
}

/** The kind of turn of a scene, or '' when it is not one (or has no ending picture, so Flow could not hold it). */
export function cameraTurnOf(clip: PairClipLike | null | undefined): CameraTurnKind | '' {
  return isFramePairClip(clip) ? cameraTurnOfText(clip?.videoPrompt) : '';
}
