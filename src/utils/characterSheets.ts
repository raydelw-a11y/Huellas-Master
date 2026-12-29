// The character sheets (Stage 4) of each picture of a clip (12/24/2026: «cada personaje, la misma cara en todos los clips»).
//
// The saved prompts carry no @Tag: the cleaner takes them out (smartParsers.ts). Two things say which sheets a picture needs:
//   - the note the parser takes from Gemini's own tags before they go (`imageSheets`, `endImageSheets`), tied to the text it
//     was taken from: a prompt that was written again no longer has it, so a note can be lost but never lie;
//   - the words of the prompt: Gemini repeats the age and the trade of the sheet («a 36-year-old pirate sloop captain»), and
//     the cleaner leaves «the adult historical figure (42-year-old coastal)» where a tag was.
// A wrong sheet is worse than none: every doubt means no sheet. Pure: the server, the page and the tests share it.
import { hashText } from '../sync/core/canonical';
import { cameraTurnOf } from './cameraTurns';

/** The people of one picture that Gemini named with their @sheet, and the mark of the text it was noted from. */
export interface SheetNote { tags: string[]; of: string }
/** One sheet for one picture: the sheet's tag and who that person is, in words the prompt understands. */
export interface PictureSheet { tag: string; who: string }

export interface SheetRef { tag: string; category?: string; prompt?: string; description?: string }

/** A sheet's name as Flow and the folder of the references have it. */
const nameOf = (tag: unknown) => `@${String(tag || '').trim().replace(/^@+/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_')}`;

const words = (s: string) => s.split(' ').filter(Boolean);
/** One people per row, narrow to wide. Colony words («Jamaican») are not here: an English-born governor is one too. */
const PEOPLES = [
  'english british', 'scottish british', 'welsh british', 'irish', 'french', 'canadian', 'dutch', 'german prussian', 'flemish', 'portuguese',
  'spanish castilian asturian sevillian andalusian basque catalan galician', 'italian roman venetian', 'mohawk indigenous', 'andean indigenous',
  'miskito indigenous', 'mexica aztec indigenous', 'maya mayan indigenous', 'mesoamerican indigenous', 'african', 'caribbean african', 'mexican',
  'american', 'argentine', 'colombian', 'greek', 'russian', 'polish', 'swedish', 'norwegian viking', 'danish', 'chinese', 'japanese', 'indian',
  'arab', 'ottoman turkish', 'egyptian', 'persian', 'jewish', 'australian', 'austrian', 'swiss',
].map(words);
const PEOPLE = new Set(PEOPLES.flat());
const FEMALE = new Set(words('female woman women lady girl wife mother daughter sister widow matron midwife queen empress noblewoman townswoman housewife nun seamstress actress laundress maid bodice heroine'));
const MALE = new Set(words('male man men boy husband father son brother king emperor nobleman monk friar gentleman mustache moustache beard bearded goatee'));
/** Trades of people who may have no sheet: they tell that a «privateer captain» is a captain. */
const TRADES = new Set(words(
  'captain governor clerk mariner sailor seaman merchant officer commander admiral general soldier printer trader master boatswain pilot privateer pirate buccaneer planter commissioner judge magistrate lawyer ' +
    'informer interpreter courier apprentice mate surgeon doctor physician chronicler historian archivist engineer architect contractor builder financier photographer steelworker ironworker connector heater catcher riveter ' +
    'cleaner shopkeeper commuter custodian supervisor entrepreneur baker cook farmer herder diver beachcomber shipowner passenger nobleman monarch king queen chairman navigator accountant scholar theologian jurist ' +
    'intendant informant director leader castaway purser helmsman carpenter mason bricklayer matron midwife witness servant slave captive official inspector guard'
));
/** Trades that many share: the age and the trade alone are not enough. */
const COMMON = new Set(words('captain commander general officer soldier sailor seaman mariner guard clerk merchant servant passenger witness farmer slave captive assistant apprentice engineer doctor official leader boy girl'));
/** Words that say nothing of who it is. */
const PLAIN = new Set(words(
  'adult mature young old elderly senior junior former veteran anonymous historical period weathered seasoned stern calm tired lean agile stocky slender distinguished passionate refined ambitious rugged ' +
    'colonial coastal royal naval local married pardoned disgraced noble capped wigged bearded haired freckled silver gray grey graying dark black white tall short clean shaven robust anxious male female man woman ' +
    'men women figure person people actor reenactment subject member crew worker assistant independent modern contemporary century early late same upper lower central north south east west great born'
));
/** What a sheet may have gained after its clips were written: origin, skin and sex. */
const ADDED = new Set(words('white black brown fair dark pale olive tan bronze skinned born european afro free male female man woman'));
const STOP = new Set(words(
  'a an the in with wearing at on by beside from inside near under over behind before against toward towards across along among while who whose that as is are was has have had holds hold stands stand sits sit seated standing ' +
    'into onto through above below around after between during of for to then his her its their beneath outside aboard amid within without shown portrayed played dressed'
));

const plainText = (s: unknown) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’`]/g, "'").replace(/\s+/g, ' ');
const singular = (w: string) =>
  w.endsWith('men') && w.length > 4 ? `${w.slice(0, -3)}man` : w.endsWith('ies') ? `${w.slice(0, -3)}y` : /(?:ss|us|is)$/.test(w) ? w : w.endsWith('s') && w.length > 4 ? w.slice(0, -1) : w;
const says = (w: string) => w.length >= 3 && !PLAIN.has(w) && !PEOPLE.has(w) && !/^\d/.test(w);
const yearsIn = (t: string) => [...t.matchAll(/\b(1\d{3}|20\d{2})(?!-ton|\d)\b/g)].map((m) => Number(m[1]));
const sexOf = (ws: string[]) => (ws.some((w) => FEMALE.has(w)) ? 'F' : ws.some((w) => MALE.has(w)) ? 'M' : '');
const splitWords = (s: string) => plainText(s).toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 2);

/** The words of a person's phrase («male stationary operating engineer»), up to whatever ends it, and where it ends. */
function phraseOf(after: string): { ws: string[]; ends: number[]; to: number } {
  const ws: string[] = [];
  const ends: number[] = []; // where each half of «jurist and theologian» ends
  const skip = /^[\s,]*/.exec(after)![0].length;
  const text = after.slice(skip);
  let to = 0;
  const re = /([a-z0-9][a-z0-9'-]*)|([,.;:()—–])/gi;
  for (let m = re.exec(text); m && !m[2] && ws.length < 12; m = re.exec(text)) {
    const w = m[1].toLowerCase();
    const next = /^[\s-]+([a-z0-9-]+)/i.exec(text.slice(re.lastIndex))?.[1]?.toLowerCase() || '';
    if (w === 'and' || w === 'or') {
      if (!next || /^(?:an?|the|his|her|their|\d.*|one|two|three|four|five|six|several)$/.test(next)) break;
      ends.push(ws.length);
      continue;
    }
    if (STOP.has(w)) break;
    // a verb ends the phrase («standing beside»); in «consulting engineer» it is part of it
    if (/ing$/.test(w) && w.length > 4 && !w.includes('-') && !TRADES.has(singular(next))) break;
    to = skip + re.lastIndex;
    const own = /'s?$/.test(w); // «the captain's hands»
    ws.push(...w.replace(/'s?$/, '').split('-').filter(Boolean));
    if (own) break;
  }
  return { ws, ends: [...ends, ws.length], to };
}

export interface Sheet { tag: string; said: string; phrase: string[]; tagWords: string[]; age: [number, number]; sex: string; peoples: Set<string>; trades: Set<string>; words: Set<string>; crew: boolean; year: number }

/** What each person's sheet says of its character. A sheet without an age (or that describes no person) matches nothing. */
export function readSheets(references: SheetRef[] | undefined): Sheet[] {
  const out: Sheet[] = [];
  for (const ref of references || []) {
    if (ref?.category !== 'persona' || !ref.tag) continue;
    const tag = nameOf(ref.tag);
    const full = plainText(ref.prompt || ref.description);
    const text = (/\bdepicting\s+([\s\S]+)$/i.exec(full) || /\bcreate an? (?:[\w-]+\s+)*?image of\s+([\s\S]+)$/i.exec(full) || ['', full])[1];
    const exact = /\b(\d{1,3})-year-old\b/i.exec(text) || /\baged?\s+(\d{1,3})\b/i.exec(text);
    const about = /\bin (?:his|her|their) (early|mid|late)?[\s-]*(\d0)s\b/i.exec(text);
    if (!exact && !about) continue;
    const ten = Number(about?.[2]);
    const age: [number, number] = exact
      ? [Number(exact[1]), Number(exact[1])]
      : ({ early: [ten, ten + 4], mid: [ten + 3, ten + 7], late: [ten + 6, ten + 9] } as any)[String(about![1] || '').toLowerCase()] || [ten, ten + 9];
    const first = /^[^,.]*/.exec(text)![0].replace(/^\s*(?:an?|the)\s+/i, '').replace(/\b\d{1,3}-year-old\s+/i, '');
    const np = phraseOf(first);
    const tagWords = splitWords(tag.replace(/_/g, ' ')).filter((w) => w.length > 2);
    const own = [...np.ws, ...tagWords];
    // A capital letter that is neither an origin nor a word of the anonymous @tag could be a real name: it does not go out
    const known = (w: string) => /-born\b/i.test(w) || splitWords(w).every((p) => PEOPLE.has(p) || PLAIN.has(p) || ADDED.has(p) || tagWords.includes(p));
    const said = words(first.slice(0, np.to)).filter((w) => !/^\p{Lu}/u.test(w) || known(w)).join(' ');
    out.push({
      tag,
      said: `${exact ? `${exact[1]}-year-old ` : ''}${said || 'person'}`,
      phrase: np.ws,
      tagWords,
      age,
      sex: sexOf(own) || sexOf(splitWords(text)),
      peoples: new Set(own.filter((w) => PEOPLE.has(w))),
      trades: new Set([...np.ends.map((i) => np.ws[i - 1] || ''), tagWords[tagWords.length - 1] || ''].map(singular).filter(says)),
      words: new Set(own.map(singular).filter(says)),
      crew: np.ws.includes('crew'),
      year: yearsIn(tag.replace(/_/g, ' '))[0] || 0,
    });
  }
  return out;
}

interface Mention { age: number; said: string; ws: string[]; group: boolean; each: boolean; at: number; to: number }

/** Every person the text gives an age: «a 30-year-old female crew member», «two mariners, 35 and 25 years old». */
function mentionsIn(t: string): Mention[] {
  const out: Mention[] = [];
  for (const m of t.matchAll(/\b(\d{1,3})-year-old\b/gi)) {
    const from = m.index! + m[0].length;
    const np = phraseOf(t.slice(from));
    // «two stunned 30-year-old sailors» are nobody in particular; «both the 24-year-old…» is one person
    const before = /(?:[a-z0-9-]+\s+){0,3}$/i.exec(t.slice(Math.max(0, m.index! - 50), m.index!))![0].trim().toLowerCase().split(/\s+/).reverse();
    const first = before.find((w) => /^(?:an?|the|one|his|her|another|two|three|four|five|six|seven|eight|nine|ten|twelve|several|many|some|dozens|both|multiple|[2-9]|\d{2})$/.test(w)) || '';
    const group = Boolean(first) && !/^(?:an?|the|one|his|her|another)$/.test(first);
    out.push({ age: Number(m[1]), said: t.slice(m.index!, from + np.to).trim(), ws: np.ws, group, each: false, at: m.index!, to: from + np.to });
  }
  for (const m of t.matchAll(/([a-z][a-z\s-]{3,60}?)[\s,(]+((?:\d{1,3}(?:\s*,\s*|\s*,?\s*and\s+)){1,4}\d{1,3})\s+years?\s+old\b/gi)) {
    const np = phraseOf(m[1].replace(/^[\s\S]*\b(?:one|two|three|four|five|six|a|an|the)\s+/i, ''));
    for (const a of m[2].match(/\d{1,3}/g)!) out.push({ age: Number(a), said: `${a}-year-old ${np.ws.map(singular).join(' ')}`, ws: np.ws, group: false, each: true, at: m.index!, to: m.index! + m[0].length });
  }
  out.sort((a, b) => a.at - b.at);
  // Propagate right-to-left so chains of 3+ ages ("the 20-year-old and one 24-year-old and a 30-year-old female crew member") share words cleanly.
  for (let i = out.length - 2; i >= 0; i--) {
    const x = out[i];
    const next = out[i + 1];
    if (x.ws.length || !next.ws.length || !/^\s*,?\s*and\s+(?:an?|the|one)\s+$/i.test(t.slice(x.to, next.at))) continue;
    x.ws = next.ws;
    x.said = `${x.age}-year-old ${next.ws.join(' ')}`;
    x.each = next.each = true;
  }
  return out;
}

const samePeople = (a: Set<string>, b: Set<string>) => [...a].some((p) => [...b].some((q) => p === q || PEOPLES.some((r) => r.includes(p) && r.includes(q))));

function compare(x: Mention, s: Sheet, sheets: Sheet[]) {
  const sex = sexOf(x.ws);
  if (x.group || (sex && s.sex && sex !== s.sex)) return null;
  const peoples = new Set(x.ws.filter((w) => PEOPLE.has(w)));
  if (peoples.size && s.peoples.size && !samePeople(peoples, s.peoples)) return null;
  // the trade is the last trade of the phrase: in «privateer captain», captain
  let at = -1;
  x.ws.forEach((w, i) => { if (TRADES.has(singular(w)) || sheets.some((o) => o.trades.has(singular(w)))) at = i; });
  const trade = at < 0 ? '' : singular(x.ws[at]);
  if (!x.each && ((trade && trade !== x.ws[at]) || x.ws.some((w) => /^(?:members|men|women|people)$/.test(w)))) return null; // «30-year-old soldiers in helmets»: a crowd
  const crew = x.ws.includes('crew') && s.crew && Boolean(sex) && sex === s.sex;
  if (trade && !s.trades.has(trade) && !crew) return null;
  // the word right before the trade says which one it is: a «consulting» engineer is not the sheet's «field» engineer
  const which = at > 0 ? singular(x.ws[at - 1]) : '';
  if (which && says(which) && !s.words.has(which) && !/(?:ed|ous|ful|ish|less|ive)$/.test(which)) return null;
  const people = [...peoples].some((p) => s.peoples.has(p));
  const shared = new Set(x.ws.map(singular).filter((w) => s.words.has(w))).size;
  const described = shared + (sex === 'F' && s.sex === 'F' ? 1 : 0);
  return { trade, word: at < 0 ? '' : x.ws[at], crew, people, foreign: peoples.size > 0 && !people, described, proof: described + (people ? 1 : 0) };
}

/** «the adult historical figure (42-year-old coastal)»: the sheet's own phrase, without some of the words of its tag. */
function sheetsInBrackets(t: string, sheets: Sheet[]): Sheet[] {
  const out: Sheet[] = [];
  for (const m of t.matchAll(/\((\d{1,3})-year-old\b([^()]{0,160})\)/gi)) {
    const left = phraseOf(m[2]).ws;
    const fits = sheets.filter((s) => {
      if (s.age[0] !== Number(m[1]) || s.age[1] !== Number(m[1])) return false;
      let i = 0;
      const gone = s.phrase.filter((w) => (w === left[i] ? (i++, false) : true));
      return i === left.length && gone.every((w) => s.tagWords.includes(w) || PEOPLE.has(w) || ADDED.has(w));
    });
    if (fits.length === 1) out.push(fits[0]);
  }
  return out;
}

export interface PictureContext {
  /** the video prompt of the same clip */
  video?: string;
  /** the starting picture of the clip before */
  previous?: string;
}

/** «with zero people present»: a still life has nobody, whatever its words say («the governor's wig on an empty chair»). */
const NOBODY_RE = /\b(?:zero|no) (?:live |visible (?:close-up )?)?people\b(?! (?:in the background|behind|around|nearby|beyond))/i;

/** The sheets that the words of one picture ask for (a starting or an ending one, or a plate). */
export function sheetsInText(prompt: string | undefined, sheets: Sheet[], ctx: PictureContext = {}): PictureSheet[] {
  const t = plainText(prompt);
  if (!t || !sheets.length || NOBODY_RE.test(t)) return [];
  const got = new Map<string, string>(sheetsInBrackets(t, sheets).map((s) => [s.tag, s.said]));
  const years = yearsIn(t);
  for (const x of mentionsIn(t)) {
    const fits: Array<{ s: Sheet; trade: string; word: string; crew: boolean; people: boolean; score: number }> = [];
    for (const s of sheets) {
      const c = compare(x, s, sheets);
      if (!c) continue;
      if (years.length && s.year && years.every((y) => Math.abs(y - s.year) > 75)) continue; // nobody lives that long
      const off = Math.max(0, s.age[0] - x.age, x.age - s.age[1]);
      const single = s.age[0] === s.age[1]; // «in his mid-40s» fits five ages: the trade alone is not enough
      const sure = off === 0 && (c.crew || c.proof >= 2 || (Boolean(c.trade) && single && !COMMON.has(c.trade)));
      // the same person some years later: a governor of 40 in 1718 is 43 in 1722
      const later = off > 0 && off <= 5 && single && Boolean(c.trade) && !COMMON.has(c.trade) && s.year > 0 && years.some((y) => y !== s.year && Math.abs(y - x.age - (s.year - s.age[0])) <= 1);
      // the whole description is the sheet's and only the age moves a little
      const near = off > 0 && off <= 2 && Boolean(c.trade) && c.described >= 3 && !c.foreign;
      if (sure || later || near) fits.push({ s, trade: c.trade, word: c.word, crew: c.crew, people: c.people, score: (off === 0 ? 10 : 0) + c.proof });
    }
    fits.sort((a, b) => b.score - a.score);
    if (!fits.length || (fits[1] && fits[1].score === fits[0].score)) continue; // two could be: none
    const { s, trade, word, crew, people } = fits[0];
    // the scene before shows somebody else of this age and trade, from another people, and this one does not say
    if (!people && s.peoples.size && ctx.previous && strangerIn(ctx.previous, x.age, trade, s)) continue;
    // «a 30-year-old female boarder braced…»: up to the trade
    if (!got.has(s.tag)) got.set(s.tag, (word && !crew && new RegExp(`^.*\\b${word}\\b`, 'i').exec(x.said)?.[0]) || x.said);
  }
  // In a list the cleaner writes «the adult historical subject, a 33-year-old mariner…», where the age is already the next
  // person's. When the video names just one more character than the picture, that is who it was.
  if (ctx.video && (t.match(/\bthe adult historical subject\b/gi) || []).length === 1) {
    const more = sheetsInText(ctx.video, sheets).filter((x) => !got.has(x.tag));
    if (more.length === 1) got.set(more[0].tag, more[0].who.replace(/^the /, ''));
  }
  return [...got].map(([tag, said]) => ({ tag, who: `the ${said}` }));
}

function strangerIn(previous: string, age: number, trade: string, s: Sheet): boolean {
  return mentionsIn(plainText(previous)).some((x) => {
    const peoples = new Set(x.ws.filter((w) => PEOPLE.has(w)));
    return x.age === age && peoples.size > 0 && !samePeople(peoples, s.peoples) && x.ws.some((w) => singular(w) === trade);
  });
}

// ---- the note of Gemini's own tags -------------------------------------------------------------------------------------

/** The mark of a picture's text: its words alone, without the label, the name of the file or the punctuation. */
export function markOf(prompt: string | undefined): string {
  const words = String(prompt || '')
    .replace(/^\s*(?:image|imagen)\s*0*\d+(?:[AB]|_END)?\s*(?:\([^)]*\))?\s*:/i, '')
    .replace(/\bfix the name\b.*$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return words ? hashText(words).slice(0, 12) : '';
}

/** The people's tags of a raw line of Gemini that have their own sheet, as the sheet writes them. */
export function sheetTagsIn(
  rawLine: string,
  references: SheetRef[] | undefined,
  opts?: { includeAllCategories?: boolean }
): string[] {
  const out: string[] = [];
  for (const m of String(rawLine || '').matchAll(/@([A-Za-z0-9][A-Za-z0-9_]*)/g)) {
    const ref = (references || []).find((r) => {
      if (!r) return false;
      if (!opts?.includeAllCategories && r.category !== 'persona') return false;
      return nameOf(r.tag).toLowerCase() === nameOf(m[1]).toLowerCase();
    });
    if (ref && !out.includes(nameOf(ref.tag))) out.push(nameOf(ref.tag));
  }
  return out;
}

export const noteOf = (tags: string[] | undefined, prompt: string | undefined): SheetNote | undefined =>
  tags?.length && prompt ? { tags, of: markOf(prompt) } : undefined;

/** At most this many people of a picture go with their sheet. */
export const MAX_SHEETS_PER_PICTURE = 3;
type SheetClip = { imagePrompt?: string; videoPrompt?: string; endImagePrompt?: string; portalType?: string; vfxEngine?: string; imageSheets?: SheetNote; endImageSheets?: SheetNote };

/** The sheets of one picture of a clip: the ones its words ask for, and the ones Gemini named. */
export function sheetsOfPicture(clip: SheetClip, side: 'start' | 'end', sheets: Sheet[], previous?: string): PictureSheet[] {
  const prompt = side === 'end' ? clip.endImagePrompt : clip.imagePrompt;
  if (!prompt || !sheets.length || NOBODY_RE.test(prompt)) return [];
  const note = side === 'end' ? clip.endImageSheets : clip.imageSheets;
  const out = sheetsInText(prompt, sheets, side === 'end' ? {} : { video: clip.videoPrompt, previous });
  // named outright: in the note, while its text is still that one, or in a prompt that was saved with its @tags
  const named = [...(note?.tags?.length && note.of === markOf(prompt) ? note.tags : []), ...Array.from(prompt.matchAll(/@\w+/g), (m) => m[0])];
  for (const tag of named) {
    const s = sheets.find((x) => x.tag.toLowerCase() === String(tag).toLowerCase());
    if (s && !out.some((x) => x.tag === s.tag)) out.push({ tag: s.tag, who: `the ${s.said}` });
  }
  // «the same man» in the ending picture, or the end of a turn around somebody: whoever is in the starting one. The far side of a portal is another world
  const portal = Boolean(clip.portalType) || clip.vfxEngine === 'LAB2_BLENDER';
  if (!out.length && side === 'end' && !portal && (/\bthe (?:exact )?same (?:anonymous )?(?:man|woman|person|people|subject)\b/i.test(prompt) || cameraTurnOf(clip))) {
    return sheetsOfPicture(clip, 'start', sheets, previous);
  }
  return out.slice(0, MAX_SHEETS_PER_PICTURE);
}

// ---- how Flow is told ---------------------------------------------------------------------------------------------------

/** «[Reference images: @Kingston_Colonial_Printer_1721 = the 42-year-old printer] », or nothing. Flow takes the pictures named so. */
export const sheetsLabel = (list: PictureSheet[] | undefined): string =>
  list?.length ? `[Reference images: ${list.map((x) => `${x.tag} = ${x.who.replace(/[[\]@;=]/g, ' ')}`).join('; ')}] ` : '';

/** The line of the order that says what a sheet is for; none when no picture of the order has one: that order stays as it was. */
export const sheetsRule = (items: Array<{ sheets?: PictureSheet[] }>): string[] =>
  items.some((x) => x.sheets?.length)
    ? ['[Reference images: @Sheet = person] means: that @Sheet of this project is the visual reference of that person, only for who he or she is: the same face, skin tone, hair or wig, beard, age and build, recognised at first sight. Clothes, hat, objects, pose, place and light come from the item itself and from the starting frame it names, and only when neither says anything from the sheet. A sheet shows ONE person from six sides on a studio background: draw that person once, inside one single full-frame scene, never a grid and never that background. An item without this label uses no sheet. Never delete, rename or make again a sheet.']
    : [];

// ---------------------------------------------------------------------------------------------------
// Multi-entity continuity sheets: personas, barcos, lugares y objetos (plan 12/29/2026)
// ---------------------------------------------------------------------------------------------------

export type ContinuityCategory = 'persona' | 'barco' | 'lugar' | 'objeto';
export const MAX_CONTINUITY_SHEETS_PER_PICTURE = 4;

export interface ContinuityPictureSheet extends PictureSheet {
  category: ContinuityCategory;
}

export interface ShipDetails {
  vesselType: string;
  masts: string;
  sizeOrTonnage: string;
  sailRig: string;
  colors: string;
  flag: string;
  steering: string;
}

export interface ShipSheetValidation {
  ok: boolean;
  tag: string;
  issues: string[];
  details: ShipDetails;
}

export interface ContinuitySheet {
  tag: string;
  category: ContinuityCategory;
  said: string;
  tagWords: string[];
  keywords: Set<string>;
  year: number;
  person?: Sheet;
  ship?: ShipDetails;
}

const SHIP_CAT_RE = /^(?:barco|nave|veh[ií]culo|ship|vessel|boat)$/i;
const OBJECT_CAT_RE = /^(?:objeto|prop|object|item|artefacto)$/i;
const PLACE_CAT_RE = /^(?:lugar|place|location|escenario|entorno)$/i;
const SHIP_KEYWORD_RE =
  /\b(?:sloop|schooner|brig|brigantine|frigate|galleon|caravel|corvette|barque|bark|man-of-war|ship|vessel|boat|balandra|goleta|bergant[ií]n|fragata|gale[oó]n|carabela|buque|barco)\b/i;
const SHIP_MASTS_RE = /\b(\d+|one|two|three|four|single|twin|double|un|dos|tres|cuatro)[- ]?(?:mast(?:ed|s)?|m[aá]stil(?:es)?)\b/i;
const SHIP_SIZE_RE = /\b(\d{1,4}(?:[.,]\d+)?[\s-]*(?:feet|foot|ft|meters?|metres?|m|tons?|tonnes?|toneladas?|pies)|(?:large|broad|full-beam|heavy|ocean-going)[\s-]+(?:sloop|schooner|brig|frigate|galleon|ship|vessel))\b/i;
const SHIP_SAIL_RE = /\b(?:gaff[- ]rig(?:ged)?|square[- ]rig(?:ged)?|square sails?|lateen|jibs?|staysails?|fore-and-aft|cangreja|foques?|velas?\s+cuadradas?|velas?\s+latinas?)\b/i;
const SHIP_COLOR_RE = /\b(?:white|black|dark|brown|ochre|grey|gray|cream|tan|weathered|tarred|painted|ochre|yellow|blue|red|green|natural wood|blanco|negro|marr[oó]n|ocre|madera|gris|crema|rojo|azul)\s+(?:hull|wood|timber|deck|canvas|sails?|casco|cubierta|velas?)\b|\b(?:hull|sails?|casco|velas?)\s+(?:painted|of|in|de|color)?\s*(?:white|black|dark|brown|ochre|grey|gray|cream|tan|weathered|tarred|blanco|negro|marr[oó]n|ocre|gris|crema)\b/i;
const SHIP_FLAG_RE = /\b(?:flag|ensign|pennant|jack|banner|colors|colours|bandera|pabell[oó]n|gallardete|cruz de borgo[nñ]a|union jack)\b/i;
const SHIP_STEERING_RE = /\b(?:tiller|whipstaff|ship'?s wheel|helm wheel|ca[nñ]a de tim[oó]n|rueda de tim[oó]n)\b/i;
const SHIP_FORBIDDEN_RE = /\b(?:modest\s+12[- ]ton|cramped)\b/i;

const GENERIC_NON_PERSON_WORDS = new Set(
  words(
    'create image aspect ratio horizontal vertical view views grid reference sheet neutral studio background even lighting depiction depicting strictly zero people present empty environment authentic period historical texture weathered wood wooden stone coastal small large old ancient'
  )
);

function classifyContinuityCategory(ref: SheetRef): ContinuityCategory {
  const cat = String(ref?.category || '').trim();
  if (/^persona$/i.test(cat)) return 'persona';
  if (SHIP_CAT_RE.test(cat)) return 'barco';
  if (OBJECT_CAT_RE.test(cat)) return 'objeto';
  if (PLACE_CAT_RE.test(cat)) return 'lugar';
  // Infer ship when category is omitted or generic but tag/prompt clearly describes a vessel
  const hint = `${String(ref?.tag || '').replace(/_/g, ' ')} ${String(ref?.description || '')}`;
  if (SHIP_KEYWORD_RE.test(hint)) return 'barco';
  return 'lugar';
}

function extractShipDetails(ref: SheetRef): ShipDetails {
  const text = plainText(`${String(ref?.tag || '').replace(/_/g, ' ')} ${ref?.prompt || ''} ${ref?.description || ''}`);
  return {
    vesselType: (SHIP_KEYWORD_RE.exec(text)?.[0] || '').toLowerCase(),
    masts: (SHIP_MASTS_RE.exec(text)?.[0] || '').toLowerCase(),
    sizeOrTonnage: (SHIP_SIZE_RE.exec(text)?.[0] || '').toLowerCase(),
    sailRig: (SHIP_SAIL_RE.exec(text)?.[0] || '').toLowerCase(),
    colors: (SHIP_COLOR_RE.exec(text)?.[0] || '').toLowerCase(),
    flag: (SHIP_FLAG_RE.exec(text)?.[0] || '').toLowerCase(),
    steering: (SHIP_STEERING_RE.exec(text)?.[0] || '').toLowerCase(),
  };
}

/**
 * Validates a ship reference sheet against `continuidad-de-personajes/SKILL.md` §1 and
 * `spec_continuidad_personajes.md` §7: type, size/tonnage, mast count, sail rig, hull/sail
 * colors, flags, and rejects `"modest 12-ton"` / `"cramped"`.
 */
export function validateShipSheet(ref: SheetRef): ShipSheetValidation {
  const tag = nameOf(ref?.tag);
  const text = plainText(`${ref?.prompt || ''} ${ref?.description || ''}`);
  const details = extractShipDetails(ref);
  const issues: string[] = [];

  if (!details.vesselType) issues.push('Falta tipo de barco (balandra, goleta, bergantín, fragata, etc.).');
  if (!details.sizeOrTonnage) issues.push('Falta eslora o tonelaje.');
  if (!details.masts) issues.push('Falta número de mástiles.');
  if (!details.sailRig) issues.push('Falta tipo de velas/aparejo.');
  if (!details.colors) issues.push('Falta color de casco o velas.');
  if (!details.flag) issues.push('Falta descripción de bandera/pabellón de la época.');
  const badMatch = SHIP_FORBIDDEN_RE.exec(text);
  if (badMatch) {
    issues.push(`Contiene término prohibido que encoge la escala del barco: «${badMatch[0]}».`);
  }

  return { ok: issues.length === 0, tag, issues, details };
}

function distinctiveKeywords(tag: string, text: string): Set<string> {
  const out = new Set<string>();
  const raw = `${tag.replace(/^@/, '').replace(/_/g, ' ')} ${text}`;
  for (const w of splitWords(raw)) {
    const s = singular(w);
    if (s.length < 4 || /^\d+$/.test(s) || GENERIC_NON_PERSON_WORDS.has(s) || STOP.has(s)) continue;
    out.add(s);
  }
  return out;
}

/**
 * Reads ALL continuity sheets (`persona`, `barco`, `lugar`, `objeto`).
 * Keeps `readSheets()` strictly persona-only for backwards compatibility.
 */
export function readContinuitySheets(references: SheetRef[] | undefined): ContinuitySheet[] {
  const out: ContinuitySheet[] = [];
  const personSheets = readSheets(references);
  const personByTag = new Map(personSheets.map((s) => [s.tag.toLowerCase(), s]));

  for (const ref of references || []) {
    if (!ref || !ref.tag) continue;
    const tag = nameOf(ref.tag);
    const category = classifyContinuityCategory(ref);
    if (category === 'persona') {
      const ps = personByTag.get(tag.toLowerCase());
      if (!ps) continue;
      out.push({
        tag: ps.tag,
        category: 'persona',
        said: ps.said,
        tagWords: ps.tagWords,
        keywords: ps.words,
        year: ps.year,
        person: ps,
      });
      continue;
    }

    const full = plainText(`${ref.prompt || ''} ${ref.description || ''}`);
    const tagWords = splitWords(tag.replace(/_/g, ' ')).filter((w) => w.length >= 3 && !/^\d{4}$/.test(w));
    const year = yearsIn(tag.replace(/_/g, ' '))[0] || yearsIn(full)[0] || 0;
    const ship = category === 'barco' ? extractShipDetails(ref) : undefined;
    const saidParts =
      category === 'barco' && ship
        ? [ship.vesselType, ship.masts].filter(Boolean).join(', ') || tag.slice(1).replace(/_/g, ' ')
        : tag.slice(1).replace(/_/g, ' ');

    out.push({
      tag,
      category,
      said: saidParts,
      tagWords,
      keywords: distinctiveKeywords(tag, ref.description || ref.prompt || ''),
      year,
      ...(ship ? { ship } : {}),
    });
  }
  return out;
}

/**
 * Matches ships, places and objects in a prompt by explicit `@Tag` or unambiguous tag-word overlap
 * (no ties, zero guessing). Persons are handled by `sheetsInText`.
 */
export function continuitySheetsInText(
  prompt: string | undefined,
  sheets: ContinuitySheet[],
  ctx: PictureContext = {}
): ContinuityPictureSheet[] {
  const raw = String(prompt || '');
  const t = plainText(raw);
  if (!t || !sheets.length) return [];

  const out: ContinuityPictureSheet[] = [];
  const seen = new Set<string>();
  const add = (sheet: ContinuitySheet, who: string) => {
    const k = sheet.tag.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ tag: sheet.tag, who, category: sheet.category });
  };

  // 1. Persons (strictly via existing battle-tested logic)
  const personSheets = sheets.filter((s) => s.person).map((s) => s.person!);
  for (const ps of sheetsInText(raw, personSheets, ctx)) {
    const found = sheets.find((s) => s.tag.toLowerCase() === ps.tag.toLowerCase());
    if (found) add(found, ps.who);
  }

  // 2. Non-persons: explicit @Tag matches first
  const nonPersons = sheets.filter((s) => s.category !== 'persona');
  const explicitTags = new Set(Array.from(raw.matchAll(/@([A-Za-z0-9][A-Za-z0-9_-]*)/g), (m) => nameOf(m[1]).toLowerCase()));
  for (const s of nonPersons) {
    if (explicitTags.has(s.tag.toLowerCase())) {
      add(s, s.said);
    }
  }

  // 3. Non-persons: unambiguous tag-word matching (requires >=2 distinctive words of its tag, or 1 unique proper noun if >=6 chars)
  const promptWords = new Set(splitWords(t).map(singular));
  const promptYears = yearsIn(t);
  for (const cat of ['barco', 'lugar', 'objeto'] as const) {
    const candidates: Array<{ sheet: ContinuitySheet; score: number }> = [];
    for (const s of nonPersons) {
      if (s.category !== cat || seen.has(s.tag.toLowerCase())) continue;
      if (promptYears.length && s.year && promptYears.every((y) => Math.abs(y - s.year) > 80)) continue;
      const distinctiveTag = s.tagWords.map(singular).filter((w) => w.length >= 4 && !GENERIC_NON_PERSON_WORDS.has(w));
      if (!distinctiveTag.length) continue;
      const hits = distinctiveTag.filter((w) => promptWords.has(w));
      const allTagWordsHit = hits.length >= 2 && hits.length === distinctiveTag.length;
      const strongPartial = hits.length >= 2 && hits.length / distinctiveTag.length >= 0.66;
      if (!allTagWordsHit && !strongPartial) continue;
      candidates.push({ sheet: s, score: hits.length + (allTagWordsHit ? 2 : 0) });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const c of candidates) {
      // Never pick a tied match inside the same category
      const tied = candidates.filter((o) => o.score === c.score).length > 1;
      if (tied && c.score === candidates[0].score) break;
      if (c.score === candidates[0].score) add(c.sheet, c.sheet.said);
    }
  }

  return out.slice(0, MAX_CONTINUITY_SHEETS_PER_PICTURE);
}

/**
 * Resolves ALL continuity sheets (persons + ships + places + objects) for one picture of a clip,
 * honouring explicit `imageSheets`/`endImageSheets` notes whose `markOf(prompt)` still matches.
 */
export function continuitySheetsOfPicture(
  clip: SheetClip,
  side: 'start' | 'end',
  sheets: ContinuitySheet[],
  previous?: string
): ContinuityPictureSheet[] {
  const prompt = side === 'end' ? clip.endImagePrompt : clip.imagePrompt;
  if (!prompt || !sheets.length) return [];

  const out: ContinuityPictureSheet[] = [];
  const seen = new Set<string>();
  const add = (item: ContinuityPictureSheet) => {
    const k = item.tag.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push(item);
  };

  // Prioritize explicit note.tags (whose markOf(prompt) still matches) FIRST so heuristics never push them past MAX=4!
  const note = side === 'end' ? clip.endImageSheets : clip.imageSheets;
  if (note?.tags?.length && note.of === markOf(prompt)) {
    for (const rawTag of note.tags) {
      const found = sheets.find((s) => s.tag.toLowerCase() === nameOf(rawTag).toLowerCase());
      if (found) {
        const label = found.category === 'persona' ? `the ${found.said.replace(/^the\s+/i, '')}` : found.said;
        add({ tag: found.tag, who: label, category: found.category });
      }
    }
  }

  // Next, persona sheets via existing helper (preserves exact NOBODY_RE and portal semantics)
  const personSheets = sheets.filter((s) => s.person).map((s) => s.person!);
  for (const ps of sheetsOfPicture(clip, side, personSheets, previous)) {
    add({ ...ps, category: 'persona' });
  }

  // Finally, non-person matches from text
  for (const item of continuitySheetsInText(prompt, sheets.filter((s) => s.category !== 'persona'))) {
    add(item);
  }

  return out.slice(0, MAX_CONTINUITY_SHEETS_PER_PICTURE);
}

/** Rule line for multi-entity continuity sheets (persons, ships, places, objects). */
export const continuitySheetsRule = (items: Array<{ sheets?: ContinuityPictureSheet[] }>): string[] =>
  items.some((x) => x.sheets?.length)
    ? ['[Reference images: @Sheet = entity] means: keep exact visual continuity for each tagged entity. For persons: same face, exact apparent age, skin tone, hair/wig, beard and build (6 views = ONE person; clothes/hat/place/light come from the item prompt). For ships: same vessel type, mast count, sail rig, hull/sail colors, steering (tiller vs wheel) and period flag. For places/objects: same architecture, lighting and exact piece count. Never draw a grid or the neutral studio background.']
    : [];
