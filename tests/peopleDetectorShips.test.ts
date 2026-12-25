// 12/24/2026: «merchant square-riggers» are ships, and the people detector took both words for people («merchant»,
// «riggers»): an empty sea (Video 36, clip 207) was treated as a scene with people and sent to the model for people. The
// phrases without people are cut from real prompts (Videos 33, 34 and 36) that all say «with zero people present».
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPromptSceneHasHumanSubjects, resolveClipFlowVideoEngine } from '../src/utils/smartParsers';

const CLIP_207 = {
  clipNumber: 207,
  imagePrompt:
    'Image 207: Create an image in 16-9 horizontal aspect ratio open cobalt Atlantic trade lanes beneath tall cumulus clouds with one small colonial sloop crossing ahead of two large merchant square-riggers, wide-angle lens, distant seascape, with zero people present, cinematic documentary realism, no text. fix the name to Inicial_207_create_an_image_in_16_9',
  videoPrompt:
    "Clip 207: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing an extreme wide shot, aerial bird's-eye view, lateral tracking shot scanning open cobalt sea as a small colonial sloop crosses ahead of two square-rigged merchant ships under full white canvas, with zero people present and zero human figures. fix the name to Clip_207_generate_a_video_in_16_9",
};

test('a scene with merchant ships and nobody in it has no people (Video 36, clip 207)', () => {
  assert.equal(detectPromptSceneHasHumanSubjects(`${CLIP_207.imagePrompt} ${CLIP_207.videoPrompt}`), false);
  assert.equal(resolveClipFlowVideoEngine(CLIP_207), 'VEO_3_1_LITE_LOWER_PRIORITY');
});

test('ships, and the buildings and goods of the trade, are not merchants', () => {
  for (const scene of [
    'an early 18th-century colonial stone dockyard quay in Jamaica overlooking anchored merchant square-riggers beside stacked oak sugar hogsheads',
    'a tight convoy of seventeenth-century Spanish merchant carracks and heavy escort galleons cuts steadily through rolling swells',
    'three wooden sixteenth-century Spanish merchant galleons gliding safely up the narrow tree-lined channel',
    'a vast sunlit seventeenth-century Spanish merchant convoy of twenty wooden ships sailing steadily eastward',
    'grounded Spanish merchant hulls sit motionless in the calm inner shallows',
    'the bay of Cadiz filled with graceful white-sailed merchant frigates departing independently under clear skies',
    'two three-masted wooden merchant-privateer ships carving twin white wakes across deep cobalt Atlantic swells',
    'a row of brick Dutch merchant houses in Amsterdam reflecting in calm gray canal water',
    'a slow pan along the gabled brick merchant counting houses lining a misty seventeenth-century Amsterdam canal',
    'a deserted sixteenth-century European merchant exchange courtyard in Antwerp at dusk with shuttered stone arcades',
    'gleaming stacks of silver pieces of eight resting beside brass merchant weights and a parchment atlas',
    'on a sunlit 1792 American colonial merchant counter in Philadelphia displaying a stack of Spanish silver',
    'weathered brick merchant buildings marking the old natural shoreline of the Hudson River',
    'an empty colonial Jamaican stone port quay lined with barrels, brass balance scales, and arched merchant storehouse doorways',
    'an antique merchant counting desk displaying brass scale weights and a closed leather ledger',
    'inside the cramped shadowed below-deck passenger hold of a 1573 Spanish galleon with hanging canvas hammocks',
    // not in a prompt yet: other names of the same ships, and the war ships whose name has a man in it
    'three towering square-riggers at anchor in a misty harbor at dawn',
    'two merchant sailing ships and a merchant three-masted bark at anchor in a misty harbor',
    'two merchant square-rigged ships under full white canvas',
    'a passenger liner steaming across a calm North Atlantic night, every porthole lit',
    'a Royal Navy man-of-war and two Spanish men-of-war exchanging broadsides far out at sea',
  ]) assert.equal(detectPromptSceneHasHumanSubjects(scene), false, scene);
});

test('real merchants are still people, also among their ships and their goods', () => {
  for (const scene of [
    'a 44-year-old merchant in a brown wool coat on a stone quay',
    '2 merchants converse beside anchored merchant square-riggers',
    'one merchant rests his arm on a barrel in front of moored merchant galleons',
    'a merchant counting silver coins on a merchant counter',
    'a seated merchant slowly unfolds a chart inside a merchant counting house',
    'a colonial merchant standing at an arched merchant storehouse doorway',
    'the merchant sails toward the harbor in a small open boat',
    'a merchant weighs sugar on brass merchant weights',
    'a merchant building a stall of rough planks on the quay',
    'the merchant ferries crates of silk across the strait',
    'an angry merchant barges into the counting room',
    'a merchant and his clerk exchange ledgers',
    'a merchant counter-signs a parchment contract by candlelight',
    'a 29-year-old merchant privateer on a quarterdeck',
    'two riggers climbing the shrouds of a square-rigger',
    '3 passengers at the rail of a passenger liner',
    'a passenger holds a paper ticket beside a moored passenger steamship',
    'merchant sailors coiling rope on a merchant ship',
    'a man of war weary and wounded, seated by a fire',
  ]) assert.equal(detectPromptSceneHasHumanSubjects(scene), true, scene);
  assert.equal(resolveClipFlowVideoEngine({ ...CLIP_207, videoPrompt: `${CLIP_207.videoPrompt} A merchant waves from the nearest deck.` }), 'OMNI_1_1_FLASH');
});

test('people at sea are people, also beside a passenger liner or a merchant galleon', () => {
  // «passenger» and «merchant» no longer count when they are a ship's, and these were the only words left in such a scene
  for (const scene of [
    'frozen survivors in cork life vests clinging to an overturned lifeboat beside the sinking passenger liner',
    'exhausted survivors rowing a lifeboat away from the sinking passenger liner',
    'twenty pirates swarming over the rail of a merchant galleon',
    'soot-covered stokers feeding the furnaces of a passenger steamer',
    'four seamen hauling a rope on the deck of a merchant brig',
  ]) assert.equal(detectPromptSceneHasHumanSubjects(scene), true, scene);
});
