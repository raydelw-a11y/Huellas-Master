// Regression tests for false-positive human detection in Stage 6 prompts:
// - Quoted text written/printed on logbooks, documents, plaques (Video 36, Clip 109: "Most of us, the chief Officers…")
// - Non-possessive furniture/room compounds ("oak court clerk desk", "oak historian desk")
// - Unworn folded garments and resting period headgear ("folded coarse wool sailor('s) jacket", "naval officer's tricorn hat")
// - Location @Tags without accidental whitespace in prefix regex (@Playa_, @Costa_, @Isla_, @Bahía_, @Teatro_, @Museo_)
// - Multi-adjective and disjunctive negations ("zero visible human figures", "no people or human figures")
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectClipHasHumanSubjects,
  detectPromptSceneHasHumanSubjects,
  resolveClipFlowVideoEngine,
  sanitizeImagePromptForFlowSafety,
  sanitizeVideoClipPromptForFlowSafety,
} from '../src/utils/smartParsers';

const CLIP_109_REAL = {
  clipNumber: 109,
  imagePrompt:
    'Image 109: Create an image in 16-9 horizontal aspect ratio, sunlit 1708 wooden ship-cabin macro photograph beside open leaded stern window overlooking sparkling daylight ocean (ZERO candles!), antique leather-bound logbook with UNRULED plain aged cream laid pages (left page cleanly blank, ZERO prompt leaks). Upper half of right page already written in dry faded dark brown-sepia iron-gall cursive, "Most of us, the chief Officers, embrac\'d this Trip of Privateering round the World, to retrieve the Losses we had sustain\'d by the Enemy." Authentic 35mm film grain, portrayed by anonymous mature adult historical reenactment actors in authentic period costume, cinematic documentary realism, safe framing composition, 8k resolution, sharp focus, no modern objects, no CGI look, no text, no spoken voice, no human speech, no music. fix the name to Inicial_109_create_an_image_in_16_9',
  videoPrompt:
    'Clip 109: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing Smooth no-hand Ken Burns documentary push-in (8.0s, 24fps, 1920x1080) over the open unruled 1708 ship logbook page displaying the exact Woodes Rogers 1712 quote (Gutenberg 55538), "Most of us, the chief Officers, embrac\'d this Trip of Privateering round the World, to retrieve the Losses we had sustain\'d by the Enemy." Zero hands, zero candles, zero letter mutation. Soft real cabin ocean wave ambience (-46.4 dB), all background furniture, architectural fixtures, and tabletop props remain 100% gravity-locked and stationary while any held object moves smoothly under natural hand control, fixed subject count from 0s to 8s, single continuous shot, strictly no shot changes, with subtle ambient foley of quiet period room tone and natural atmospheric acoustics. cinematic documentary realism, safe framing composition, 8k resolution, sharp focus, no modern objects, no CGI look, no text, no spoken voice, no human speech, no music. fix the name to Clip_109_generate_a_video_in_16_9',
};

test('Video 36 Clip 109 (logbook page quoting "Officers") is detected as no-people and routes to Lower Priority', () => {
  assert.equal(detectClipHasHumanSubjects(CLIP_109_REAL), false);
  assert.equal(resolveClipFlowVideoEngine(CLIP_109_REAL), 'VEO_3_1_LITE_LOWER_PRIORITY');

  // Re-normalizing Clip 109 must emit no-people clauses rather than reenactment actors or hand control
  const cleanImg = sanitizeImagePromptForFlowSafety(CLIP_109_REAL.imagePrompt, undefined, undefined, {
    clipNumber: 109,
  });
  const cleanVid = sanitizeVideoClipPromptForFlowSafety(CLIP_109_REAL.videoPrompt, undefined, undefined, {
    clipNumber: 109,
    durationSec: 8,
  });
  assert.doesNotMatch(cleanImg, /reenactment\s+actors/i);
  assert.match(cleanImg, /with\s+(?:no|zero)\s+people\s+present/i);
  assert.doesNotMatch(cleanVid, /under\s+natural\s+hand\s+control/i);
  assert.match(cleanVid, /with\s+(?:no|zero)\s+people\s+present\s+and\s+zero\s+human\s+figures/i);
});

test('quoted text on documents, plaques, or books does not create fake people, while real people outside quotes stay true', () => {
  for (const emptyDoc of [
    'Sunlit oak table with an open 1712 logbook reading "Most of us, the chief Officers, sailed round the World."',
    'Macro close-up of a brass harbor plaque engraved «Here fell twelve sailors and two captains in 1718».',
    'Aged pamphlet cover printed with “The Tryals of Captain Rackham and other Pirates” resting flat on dark oak.',
    'Close-up on a weathered parchment letter bearing the single quoted word "King" in faded brown ink.',
  ]) {
    assert.equal(detectPromptSceneHasHumanSubjects(emptyDoc), false, emptyDoc);
  }

  for (const realPeople of [
    // Real person + quoted proclamation (Video 36 Clip 176 pattern)
    'Over the wool shoulder of a 40-year-old English colonial governor pressing a brass seal onto a proclamation reading "By His Majesty the King, 1720".',
    // Inch mark (12") must NEVER pair with a later quote and swallow the person between them
    'A 12" brass telescope held by a 40-year-old captain inspecting a chart titled "Nassau Harbor".',
    // Real person with quoted epithet
    'A 36-year-old pirate known as "Calico Jack" leans against the wet oak quarterdeck rail.',
  ]) {
    assert.equal(detectPromptSceneHasHumanSubjects(realPeople), true, realPeople);
  }
});

test('non-possessive desks, folded garments, and resting headgear are objects; real people with them stay people', () => {
  for (const emptyObj of [
    'Sunlit 1720 colonial oak court clerk desk beside an open shuttered window displaying a closed leather ledger.',
    'Inside a Georgian courtroom showing a bare oak clerk desk holding two neat stacks of folded cream parchments.',
    'A quiet sunlit oak historian desk holding stacked aged cream pamphlets, brass inkpot, and dried goose quills.',
    "Looking straight down onto an aged oak table holding neatly folded coarse grey wool sailor's jacket and linen shirt.",
    'A warm lamp-lit oak table arranging a closed 1924 reference book and a folded coarse wool sailor jacket.',
    "Inside an empty paneled 1720 admiralty office showing a naval officer's tricorn hat and brass spyglass on sunlit oak.",
  ]) {
    assert.equal(detectPromptSceneHasHumanSubjects(emptyObj), false, emptyObj);
  }

  for (const realPeople of [
    'A historian at his desk turning the pages of a leather chronicle.',
    'A clerk sitting at a bare oak clerk desk dipping a goose quill.',
    'Wide shot watching the captain study the sea chart beside the helm.',
    'A 35-year-old man wearing a naval officer\'s tricorn hat beside the rail.',
    'A weathered sailor holding a folded coarse wool jacket on deck.',
  ]) {
    assert.equal(detectPromptSceneHasHumanSubjects(realPeople), true, realPeople);
  }
});

test('Spanish location @Tags without spaces and multi-adjective / disjunctive negations behave accurately', () => {
  for (const locTag of [
    'Wide shot of @Playa_Norte at sunrise with calm waves.',
    'Aerial view over @Costa_Caribe under trade clouds.',
    'Quiet stone courtyard inside @Museo_Naval in morning light.',
    'Calm anchorage at @Bahía_Nassau with anchored wooden sloops.',
  ]) {
    assert.equal(detectPromptSceneHasHumanSubjects(locTag), false, locTag);
  }
  assert.equal(detectPromptSceneHasHumanSubjects('Medium shot of @Pirata_Anne standing on oak planks.'), true);

  for (const negated of [
    'Sunlit stone quay with zero visible human figures and stacked barrels.',
    'Moonlit timber deck devoid of any people or human figures.',
    'Empty colonial courtroom with no people or figures in the frame.',
  ]) {
    assert.equal(detectPromptSceneHasHumanSubjects(negated), false, negated);
  }

  // Positive clause after a comma + "and" must NEVER be swallowed by a preceding negation
  assert.equal(
    detectPromptSceneHasHumanSubjects('Empty front gate with no guards, and two men wait beside the stone wall.'),
    true
  );
  assert.equal(
    detectPromptSceneHasHumanSubjects('Quiet shoreline with no crowds, and people standing on the hill.'),
    true
  );
});
