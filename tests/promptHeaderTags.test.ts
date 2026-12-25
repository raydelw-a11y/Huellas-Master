// The header of a prompt with [tags] before its colon (12/24/2026, Videos 34, 35 and 36): the server writes «Image 352
// [B-Roll: STATIC_ZOOM_IN]: …» on a row that shows a real photo, and the page's template wrapped itself around the whole
// line («… B-roll plate showing Image 352, Create an image in 16-9 horizontal aspect ratio …»).
// Run: npx tsx --test tests/promptHeaderTags.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAutomaticFlowPolicyShield,
  applyStaticBrollMotionToClip,
  buildRawClipsTextWithHeader,
  normalizeBrollImagePrompt,
  sanitizeImagePromptForFlowSafety,
  sanitizeVideoClipPromptForFlowSafety,
} from '../src/utils/smartParsers';

const PLATE =
  'Image 101: Create an image in 16-9 horizontal aspect ratio structured as a completely still archival documentary B-roll plate showing an antique 1717 royal parchment proclamation laid flat across dark crimson velvet, soft daylight, macro lens, empty table, with zero people present, cinematic documentary realism, safe framing composition, 8k resolution, sharp focus, no modern objects, no CGI look, no text, no spoken voice, no human speech, no music. [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to Broll_101_create_an_image_in_16_9';
// what formatServerBrollImagePromptLine (server.ts) leaves on the clip
const useRealPhoto = (prompt: string, motion = 'STATIC_PAN_LEFT') => prompt.replace(/^Image 101(?: \[B-Roll: [A-Z_]+\])?:/, `Image 101 [B-Roll: ${motion}]:`);
const templates = (prompt: string) => (prompt.match(/\bCreate an image\b/g) || []).length;
const clipOf = (imagePrompt: string): any => ({ id: 'clip-101', clipNumber: 101, isStaticBroll: true, brollCameraMotion: 'pan_left', imagePrompt, videoPrompt: '' });
const imageLine = (raw: string) => raw.split('\n').find((l) => l.startsWith('Image 101'));

test('a real photo on a static B-Roll row: the template is written again once, not inside itself', () => {
  const tagged = useRealPhoto(PLATE);
  assert.match(tagged, /^Image 101 \[B-Roll: STATIC_PAN_LEFT\]: Create an image/);
  const clean = sanitizeImagePromptForFlowSafety(tagged, undefined, undefined, { isStaticBroll: true, clipNumber: 101, durationSec: 8 });
  assert.equal(clean, PLATE);
  assert.equal(normalizeBrollImagePrompt(clean, 101, '', 8, 'pan_left'), PLATE);
  assert.equal(imageLine(buildRawClipsTextWithHeader([clipOf(tagged)])), PLATE);
  assert.equal(applyStaticBrollMotionToClip(clipOf(tagged), true, 'zoom_out').imagePrompt, PLATE);
});

test('changing the photo again and again leaves the prompt as it was', () => {
  let prompt = PLATE;
  for (const motion of ['STATIC_ZOOM_IN', 'STATIC_TILT_UP', 'STATIC_ZOOM_IN']) {
    prompt = imageLine(buildRawClipsTextWithHeader([clipOf(useRealPhoto(prompt, motion))])) as string;
    assert.equal(prompt, PLATE);
  }
});

test('the tag may follow the time of the scene, and other tags and labels are headers too', () => {
  const withTime = PLATE.replace('Image 101:', 'Image 101 (13:20 - 13:28 | 8s) [B-Roll: STATIC_ZOOM_IN]:');
  assert.equal(sanitizeImagePromptForFlowSafety(withTime), PLATE);
  const plateA = 'Create an image in 16-9 horizontal aspect ratio of a rain-streaked cabin window at night, zero people present';
  assert.equal(
    sanitizeImagePromptForFlowSafety(`Image 12A [Engine: LAB2_VFX] [Portal: GLASS_PASS]: ${plateA}`),
    sanitizeImagePromptForFlowSafety(`Image 12A: ${plateA}`)
  );
  assert.equal(
    sanitizeImagePromptForFlowSafety(`Image 21_END [Frames: START_END]: ${plateA}`),
    sanitizeImagePromptForFlowSafety(`Image 21_END: ${plateA}`)
  );
  const video = 'Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing moonlit waves with zero people present';
  assert.equal(sanitizeVideoClipPromptForFlowSafety(`Clip 09 [Time: 01:04 - 01:12]: ${video}`), sanitizeVideoClipPromptForFlowSafety(`Clip 09: ${video}`));
  // a tag with another one inside is one tag
  const lite = '[Model: Veo 3.1 - Lite [Lower Priority]]';
  assert.equal(sanitizeVideoClipPromptForFlowSafety(`Clip 09 ${lite}: ${video}`), sanitizeVideoClipPromptForFlowSafety(`Clip 09: ${video}`));
  assert.equal(sanitizeVideoClipPromptForFlowSafety(`Clip 09 (01:04 - 01:12) [Duration: 8s] ${lite}: ${video}`), sanitizeVideoClipPromptForFlowSafety(`Clip 09: ${video}`));
  assert.equal(sanitizeImagePromptForFlowSafety(`Image 21 ${lite} [Era: 1717]: ${plateA}`), sanitizeImagePromptForFlowSafety(`Image 21: ${plateA}`));
  // the same tag without its last bracket ends at the one it has: the label goes, and the prompt after it stays whole
  const open = lite.slice(0, -1);
  assert.equal(sanitizeVideoClipPromptForFlowSafety(`Clip 09 (01:04 - 01:12) ${open} [Duration: 8s]: ${video}`), sanitizeVideoClipPromptForFlowSafety(`Clip 09: ${video}`));
  assert.match(sanitizeVideoClipPromptForFlowSafety(`Clip 09 ${open}: ${video} [Motion: CALM]] - a slow tide`), /showing moonlit waves/);
  // a label with many odd tags and no colon is given up at once (it took seconds: twice the time for each tag more)
  const from = process.cpuUsage();
  for (const group of ['[a [b] [c [d]] ', '[a [b] (x] (y) ']) assert.match(sanitizeVideoClipPromptForFlowSafety(`Clip 09 ${group.repeat(24)}x ${video}`), /showing moonlit waves/);
  const used = process.cpuUsage(from);
  assert.ok((used.user + used.system) / 1000 < 1500, `${Math.round((used.user + used.system) / 1000)} ms`);
});

test('a prompt that was already nested never gets one more level', () => {
  const nested = PLATE.replace('B-roll plate showing an antique', 'B-roll plate showing Image 101, Create an image in 16-9 horizontal aspect ratio an antique');
  assert.equal(templates(nested), 2);
  const again = imageLine(buildRawClipsTextWithHeader([clipOf(useRealPhoto(nested))])) as string;
  assert.equal(templates(again), 2);
});

test('a B-Roll turned into a clip again: its video prompt never carries the opening of the image prompt', () => {
  for (const aspect of ['16-9 horizontal', '16:9 horizontal', '9-16 vertical', '9:16 vertical']) {
    const { videoPrompt } = applyStaticBrollMotionToClip(clipOf(PLATE.replace('16-9 horizontal', aspect)), false);
    assert.match(videoPrompt, /camera glide across an antique 1717 royal parchment proclamation/, aspect);
    assert.equal((videoPrompt.match(/aspect ratio/g) || []).length, 1, aspect);
  }
});

test('«dead centre» is a place of the frame, like «dead center», and not somebody dead', () => {
  for (const centre of ['dead center', 'dead centre']) assert.equal(applyAutomaticFlowPolicyShield(`a brass bell standing ${centre} on an oak table`), 'a brass bell standing exact center on an oak table');
});
