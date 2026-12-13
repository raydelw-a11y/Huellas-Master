// Documentary graphics — each documentary's own design (decided by the user on 12/06/2026: Gemini chooses it from
// the documentary's era, place and theme, the whole combination never repeats, everything can be changed by hand,
// documentaries that already had graphics keep today's look).
//
// A design changes COLOURS and FONTS only; shapes and animations stay the same for every documentary. The layouts in
// docGraphics.ts keep working with the three classic font names, which here stand for ROLES:
//   'League Gothic' → the poster letters (date line, the thesis answer, stamps)
//   'Georgia'       → the text letters (place line, quotes, the old belief, route labels)
//   'Courier New'   → the name-tag letters
// A design swaps the font of each role (scaled so its capitals stand as tall as the classic font's, a little smaller
// when the font is much wider) and the colours. Without a design every value is exactly the classic one, so
// documentaries without a design render byte for byte as before.
import { DOC_GRAPHIC_COLORS, type DocGraphicFontName, type DocGraphicMeasure } from './docGraphics';

export type DocGraphicColorKey = keyof typeof DOC_GRAPHIC_COLORS;
export type DocGraphicPalette = Record<DocGraphicColorKey, string>;
export type DocGraphicsFontRole = 'poster' | 'text' | 'name';

export interface DocGraphicsFontDef {
  id: string;
  /** Name shown in the selectors */
  label: string;
  /** Family name libass looks for and the CSS family the page registers it under */
  ass: string;
  bold: boolean;
  /** File the render reads: in data/fonts, or an absolute system path */
  file: string;
  /** File the page fetches from the Mac (GET /api/viral-clips/font/:file); absent: a font every Apple device has */
  webFile?: string;
  /** TTF metrics libass uses: (winAscent + winDescent) / em and winAscent / em */
  heightRatio: number;
  ascentRatio: number;
  /** Height of a capital / em */
  capEm: number;
  /** Average advance / em of a capitals sample and of a mixed-case Spanish sample */
  wUp: number;
  wMix: number;
  roles: DocGraphicsFontRole[];
  /**
   * Roles it only takes in the graphics of the Viral Clips, when they follow the clips' own design (their title
   * and caption letters; see docGraphicsDesignFromViralStyle). Never offered to Gemini or in the hand panel.
   */
  clipRoles?: DocGraphicsFontRole[];
  /** Poster rows in this font are written with capitals only at the start of the main words (blackletter, script) */
  posterCase?: 'capitalized';
  /** What it suits, for Gemini (English) */
  mood: string;
}

const D = (
  id: string,
  label: string,
  ass: string,
  file: string,
  m: { heightRatio: number; ascentRatio: number; capEm: number; wUp: number; wMix: number },
  roles: DocGraphicsFontRole[],
  mood: string,
  extra: Partial<DocGraphicsFontDef> = {}
): DocGraphicsFontDef => ({ id, label, ass, bold: false, file, webFile: file, ...m, roles, mood, ...extra });

// Metrics measured from the TTF files in data/fonts (capital heights from the Viral Clips measurements where
// they exist, the same libass engine)
export const DOC_GRAPHICS_FONTS: DocGraphicsFontDef[] = [
  // The three classic fonts (today's look)
  D('league_gothic', 'League Gothic', 'League Gothic', 'LeagueGothic.ttf', { heightRatio: 1.3015, ascentRatio: 1.0515, capEm: 0.7386, wUp: 0.3137, wMix: 0.26 }, ['poster'], 'tall condensed film-poster capitals; neutral, any era', { clipRoles: ['name'] }),
  D('georgia', 'Georgia', 'Georgia', 'Georgia-Bold.ttf', { heightRatio: 1.1362, ascentRatio: 0.917, capEm: 0.6929, wUp: 0.6643, wMix: 0.5163 }, ['text'], 'classic bookish serif; neutral, any era', { bold: true, webFile: undefined }),
  D('courier_new', 'Courier New', 'Courier New', '/System/Library/Fonts/Supplemental/Courier New Bold.ttf', { heightRatio: 1.1328, ascentRatio: 0.8325, capEm: 0.5918, wUp: 0.6001, wMix: 0.6001 }, ['name'], 'plain typewriter; archives, files, any era', { bold: true, webFile: undefined }),
  // Poster letters
  D('bebas_neue', 'Bebas Neue', 'Bebas Neue', 'BebasNeue-Regular.ttf', { heightRatio: 1.3, ascentRatio: 0.95, capEm: 0.702, wUp: 0.344, wMix: 0.344 }, ['poster'], 'clean modern condensed capitals; 20th-21st century, cities, engineering', { clipRoles: ['name'] }),
  D('anton', 'Anton', 'Anton', 'Anton-Regular.ttf', { heightRatio: 1.7334, ascentRatio: 1.4043, capEm: 0.8624, wUp: 0.4182, wMix: 0.3968 }, ['poster'], 'very heavy condensed headline; disasters, wars, breaking news', { clipRoles: ['name'] }),
  D('staatliches', 'Staatliches', 'Staatliches', 'Staatliches-Regular.ttf', { heightRatio: 1.312, ascentRatio: 1.006, capEm: 0.6986, wUp: 0.3844, wMix: 0.3846 }, ['poster', 'name'], 'Bauhaus capitals; modern architecture, design, interwar Europe'),
  D('fjalla_one', 'Fjalla One', 'Fjalla One', 'FjallaOne-Regular.ttf', { heightRatio: 1.6162, ascentRatio: 1.3193, capEm: 0.8364, wUp: 0.4194, wMix: 0.3803 }, ['poster', 'text', 'name'], 'condensed humanist sans; nature, polar and mountain expeditions'),
  D('cinzel_decorative', 'Cinzel Decorative', 'Cinzel Decorative', 'CinzelDecorative-Bold.ttf', { heightRatio: 1.348, ascentRatio: 0.976, capEm: 0.75, wUp: 0.6201, wMix: 0.6247 }, ['poster'], 'Roman inscription capitals; Rome, Greece, ancient empires'),
  D('marcellus_sc', 'Marcellus SC', 'Marcellus SC', 'MarcellusSC-Regular.ttf', { heightRatio: 1.2539, ascentRatio: 0.9741, capEm: 0.7022, wUp: 0.5558, wMix: 0.4716 }, ['poster', 'text'], 'elegant classical Roman capitals; antiquity, Renaissance, museums'),
  D('piedra', 'Piedra', 'Piedra', 'Piedra-Regular.ttf', { heightRatio: 1.301, ascentRatio: 0.973, capEm: 0.8196, wUp: 0.5039, wMix: 0.4006 }, ['poster'], 'letters carved in stone; prehistory, Aztec, Maya, Inca'),
  D('uncial_antiqua', 'Uncial Antiqua', 'Uncial Antiqua', 'UncialAntiqua-Regular.ttf', { heightRatio: 1.3159, ascentRatio: 0.9858, capEm: 0.9343, wUp: 0.681, wMix: 0.5621 }, ['poster'], 'uncial manuscript; early Middle Ages, monasteries, Celts, Vikings'),
  D('metamorphous', 'Metamorphous', 'Metamorphous', 'Metamorphous-Regular.ttf', { heightRatio: 1.25, ascentRatio: 0.9629, capEm: 0.75, wUp: 0.6709, wMix: 0.5503 }, ['poster'], 'medieval legend lettering; myths, legends, alchemy'),
  D('trade_winds', 'Trade Winds', 'Trade Winds', 'TradeWinds-Regular.ttf', { heightRatio: 1.4531, ascentRatio: 0.9951, capEm: 0.7956, wUp: 0.6649, wMix: 0.519 }, ['poster'], 'old sea-chart lettering; navigation, sea voyages, the Caribbean'),
  D('old_standard', 'Old Standard', 'Old Standard TT', 'OldStandard-Bold.ttf', { heightRatio: 1.23, ascentRatio: 0.948, capEm: 0.7165, wUp: 0.6395, wMix: 0.4494 }, ['poster', 'text', 'name'], '19th-century scientific book type; science, medicine, inventions', { bold: true }),
  D('abril_fatface', 'Abril Fatface', 'Abril Fatface', 'AbrilFatface-Regular.ttf', { heightRatio: 1.349, ascentRatio: 1.058, capEm: 0.7015, wUp: 0.5833, wMix: 0.4611 }, ['poster'], 'heavy elegant 19th-century headline; press, high society'),
  D('playfair', 'Playfair Display', 'Playfair Display', 'PlayfairDisplay-Bold.ttf', { heightRatio: 1.41, ascentRatio: 1.159, capEm: 0.7085, wUp: 0.5969, wMix: 0.4612 }, ['poster', 'text', 'name'], 'editorial serif; political history, biographies', { bold: true }),
  D('yeseva_one', 'Yeseva One', 'Yeseva One', 'YesevaOne-Regular.ttf', { heightRatio: 1.389, ascentRatio: 1.079, capEm: 0.7014, wUp: 0.6052, wMix: 0.5092 }, ['poster', 'text'], 'serif with character; royalty, belle époque'),
  D('rye', 'Rye', 'Rye', 'Rye-Regular.ttf', { heightRatio: 1.25, ascentRatio: 0.9863, capEm: 0.7688, wUp: 0.6377, wMix: 0.5302 }, ['poster'], 'Wild West poster; 19th-century America, gold rush, railroads'),
  D('sancreek', 'Sancreek', 'Sancreek', 'Sancreek-Regular.ttf', { heightRatio: 1.3877, ascentRatio: 1.0273, capEm: 0.791, wUp: 0.4941, wMix: 0.4552 }, ['poster'], 'ornate tuscan woodtype; circus, fairs, 19th-century shows'),
  D('ultra', 'Ultra', 'Ultra', 'Ultra-Regular.ttf', { heightRatio: 1.2827, ascentRatio: 1.0088, capEm: 0.7215, wUp: 0.7245, wMix: 0.6305 }, ['poster'], 'fat slab woodtype; old newspapers, frontier towns'),
  D('alfa_slab', 'Alfa Slab One', 'Alfa Slab One', 'AlfaSlabOne-Regular.ttf', { heightRatio: 1.565, ascentRatio: 1.238, capEm: 0.7825, wUp: 0.6761, wMix: 0.5349 }, ['poster'], 'heavy slab; industry, construction, machines', { clipRoles: ['name'] }),
  D('limelight', 'Limelight', 'Limelight', 'Limelight-Regular.ttf', { heightRatio: 1.2173, ascentRatio: 0.9102, capEm: 0.703, wUp: 0.5901, wMix: 0.534 }, ['poster'], 'art deco marquee; 1920s-30s, skyscrapers, jazz age'),
  D('righteous', 'Righteous', 'Righteous', 'Righteous-Regular.ttf', { heightRatio: 1.2417, ascentRatio: 0.9849, capEm: 0.7047, wUp: 0.5744, wMix: 0.4693 }, ['poster'], 'rounded deco; 1930s-70s design, pop culture', { clipRoles: ['name'] }),
  D('kelly_slab', 'Kelly Slab', 'Kelly Slab', 'KellySlab-Regular.ttf', { heightRatio: 1.212, ascentRatio: 0.962, capEm: 0.7514, wUp: 0.5482, wMix: 0.4454 }, ['poster', 'text', 'name'], 'geometric constructivist slab; revolutions, avant-garde 1910s-30s'),
  D('germania_one', 'Germania One', 'Germania One', 'GermaniaOne-Regular.ttf', { heightRatio: 1.161, ascentRatio: 0.911, capEm: 0.714, wUp: 0.4397, wMix: 0.3861 }, ['poster'], 'angular German lettering; Prussia, Germany, central Europe'),
  D('ruslan_display', 'Ruslan Display', 'Ruslan Display', 'RuslanDisplay-Regular.ttf', { heightRatio: 1.101, ascentRatio: 0.704, capEm: 0.501, wUp: 0.6208, wMix: 0.6209 }, ['poster'], 'old Slavic lettering; tsarist Russia, eastern Europe'),
  D('russo_one', 'Russo One', 'Russo One', 'RussoOne-Regular.ttf', { heightRatio: 1.205, ascentRatio: 0.926, capEm: 0.7019, wUp: 0.6176, wMix: 0.515 }, ['poster', 'name'], 'technical Soviet-style sans; space race, Cold War, technology'),
  D('special_elite', 'Special Elite', 'Special Elite', 'SpecialElite-Regular.ttf', { heightRatio: 1, ascentRatio: 0.7031, capEm: 0.71, wUp: 0.5504, wMix: 0.5252 }, ['poster', 'text', 'name'], 'worn typewriter; espionage, secret files, 20th-century wars'),
  D('black_ops', 'Black Ops One', 'Black Ops One', 'BlackOpsOne-Regular.ttf', { heightRatio: 1.4263, ascentRatio: 1.0898, capEm: 0.649, wUp: 0.6194, wMix: 0.5452 }, ['poster'], 'military stencil; modern armies, operations, weapons'),
  D('stardos_stencil', 'Stardos Stencil', 'Stardos Stencil', 'StardosStencil-Bold.ttf', { heightRatio: 1.3794, ascentRatio: 0.9736, capEm: 0.6966, wUp: 0.5842, wMix: 0.4675 }, ['poster'], 'serif stencil on crates; world wars, shipping, expeditions', { bold: true }),
  D('graduate', 'Graduate', 'Graduate', 'Graduate-Regular.ttf', { heightRatio: 1.313, ascentRatio: 1.033, capEm: 0.7517, wUp: 0.5922, wMix: 0.5922 }, ['poster'], 'college slab; sports, universities, 20th-century USA'),
  D('bowlby_sc', 'Bowlby One SC', 'Bowlby One SC', 'BowlbyOneSC-Regular.ttf', { heightRatio: 1.5254, ascentRatio: 1.0977, capEm: 0.7589, wUp: 0.6577, wMix: 0.5978 }, ['poster'], 'thick poster capitals; 1950s-70s, big bold stories', { clipRoles: ['name'] }),
  D('archivo_black', 'Archivo Black', 'Archivo Black', 'ArchivoBlack-Regular.ttf', { heightRatio: 1.347, ascentRatio: 1.035, capEm: 0.6903, wUp: 0.6774, wMix: 0.5466 }, ['poster'], 'heavy grotesque; contemporary topics, science, economy', { clipRoles: ['name'] }),
  D('permanent_marker', 'Permanent Marker', 'Permanent Marker', 'PermanentMarker-Regular.ttf', { heightRatio: 1.4268, ascentRatio: 1.1094, capEm: 0.7562, wUp: 0.6154, wMix: 0.5251 }, ['poster'], 'marker pen; crime, unsolved cases, street stories'),
  // Text letters
  D('zilla_slab', 'Zilla Slab', 'Zilla Slab', 'ZillaSlab-Bold.ttf', { heightRatio: 1.2, ascentRatio: 0.944, capEm: 0.651, wUp: 0.5629, wMix: 0.4368 }, ['text', 'name'], 'readable slab serif; reports, industry, 20th century', { bold: true }),
  D('im_fell', 'IM Fell English', 'IM FELL English SC', 'IMFeENsc28P.ttf', { heightRatio: 1.2686, ascentRatio: 0.9053, capEm: 0.6819, wUp: 0.6286, wMix: 0.4387 }, ['text'], 'worn 17th-century printing type; exploration, pirates, 1500s-1700s', { clipRoles: ['poster'] }),
  D('almendra', 'Almendra', 'Almendra', 'Almendra-Bold.ttf', { heightRatio: 1.296, ascentRatio: 0.951, capEm: 0.6707, wUp: 0.5206, wMix: 0.4345 }, ['text'], 'Spanish calligraphic hand; Golden Age, conquest, viceroyalties', { bold: true, clipRoles: ['poster'], posterCase: 'capitalized' }),
  D('barlow_condensed', 'Barlow Condensed', 'Barlow Condensed ExtraBold', 'BarlowCondensed-ExtraBold.ttf', { heightRatio: 1.349, ascentRatio: 1.075, capEm: 0.7015, wUp: 0.4212, wMix: 0.3696 }, ['text', 'name'], 'condensed technical sans; engineering, transport, modern era'),
  // Letters of the Viral Clips designs that the graphics did not have (measured from their TTF files, 12/12/2026):
  // only for the clips' graphics when they follow the clips' design (clipRoles), so the documentaries' own
  // graphics, Gemini's list and the hand panel stay as they were
  D('pirata_one', 'Pirata One', 'Pirata One', 'PirataOne-Regular.ttf', { heightRatio: 1.285, ascentRatio: 1.006, capEm: 0.8031, wUp: 0.376, wMix: 0.3491 }, [], 'readable blackletter; medieval Europe', { clipRoles: ['poster'], posterCase: 'capitalized' }),
  D('caesar_dressing', 'Caesar Dressing', 'Caesar Dressing', 'CaesarDressing-Regular.ttf', { heightRatio: 1.2188, ascentRatio: 0.9932, capEm: 0.7435, wUp: 0.4773, wMix: 0.4368 }, [], 'rough hand-cut Greek/Roman letters', { clipRoles: ['poster'] }),
  D('arial_black', 'Arial Black', 'Arial Black', '/System/Library/Fonts/Supplemental/Arial Black.ttf', { heightRatio: 1.4102, ascentRatio: 1.1006, capEm: 0.7192, wUp: 0.684, wMix: 0.5459 }, [], 'the classic heavy caption letter', { bold: true, webFile: undefined, clipRoles: ['name'] }),
  D('poppins_black', 'Poppins Black', 'Poppins Black', 'Poppins-Black.ttf', { heightRatio: 1.762, ascentRatio: 1.135, capEm: 0.7092, wUp: 0.5985, wMix: 0.5214 }, [], 'geometric, modern and friendly', { clipRoles: ['name'] }),
  D('passion_one', 'Passion One', 'Passion One Black', 'PassionOne-Black.ttf', { heightRatio: 1.101, ascentRatio: 0.835, capEm: 0.6248, wUp: 0.5174, wMix: 0.4336 }, [], 'compact and punchy', { clipRoles: ['name'] }),
  D('lilita_one', 'Lilita One', 'Lilita One', 'LilitaOne-Regular.ttf', { heightRatio: 1.143, ascentRatio: 0.923, capEm: 0.7029, wUp: 0.5305, wMix: 0.42 }, [], 'soft rounded, warm', { clipRoles: ['name'] }),
  D('titan_one', 'Titan One', 'Titan One', 'TitanOne-Regular.ttf', { heightRatio: 1.145, ascentRatio: 0.97, capEm: 0.7128, wUp: 0.6098, wMix: 0.5351 }, [], 'very round and bold', { clipRoles: ['name'] }),
  D('paytone_one', 'Paytone One', 'Paytone One', 'PaytoneOne-Regular.ttf', { heightRatio: 1.63, ascentRatio: 1.25, capEm: 0.6887, wUp: 0.5828, wMix: 0.5119 }, [], 'rounded sans, clear', { clipRoles: ['name'] }),
  D('changa_one', 'Changa One', 'Changa One', 'ChangaOne-Regular.ttf', { heightRatio: 1.062, ascentRatio: 0.882, capEm: 0.6292, wUp: 0.5148, wMix: 0.4466 }, [], 'squared, strong', { clipRoles: ['name'] }),
];

export const docGraphicsFontById = (id: string | undefined | null): DocGraphicsFontDef | undefined =>
  DOC_GRAPHICS_FONTS.find((f) => f.id === id);
export const docGraphicsFontByAss = (ass: string | undefined | null): DocGraphicsFontDef | undefined =>
  DOC_GRAPHICS_FONTS.find((f) => f.ass === ass);
export const docGraphicsFontsFor = (role: DocGraphicsFontRole): DocGraphicsFontDef[] =>
  DOC_GRAPHICS_FONTS.filter((f) => f.roles.includes(role));
/** True when a font can draw a role: in any design, or (`inClips`) only in the Viral Clips' graphics */
export const docGraphicsFontTakesRole = (f: DocGraphicsFontDef | undefined, role: DocGraphicsFontRole, inClips = false): boolean =>
  Boolean(f && (f.roles.includes(role) || (inClips && (f.clipRoles || []).includes(role))));

/** The classic font of each role (the role names the layouts use) */
export const ROLE_OF_CLASSIC_FONT: Record<DocGraphicFontName, DocGraphicsFontRole> = {
  'League Gothic': 'poster',
  Georgia: 'text',
  'Courier New': 'name',
};
const CLASSIC_FONT_ID: Record<DocGraphicsFontRole, string> = { poster: 'league_gothic', text: 'georgia', name: 'courier_new' };

// ---------------------------------------------------------------------------------------------------
// The design
// ---------------------------------------------------------------------------------------------------

export interface DocGraphicsDesign {
  posterFont: string;
  textFont: string;
  nameFont: string;
  /** Dates, the thesis frame, map routes */
  accent: string;
  /** Quote cards */
  paper: string;
  /** Name tags and the thesis panel (always dark) */
  tape: string;
  /** Red-pen marks: circles, strike lines, stamps, the name tag's pointer */
  mark: string;
  /** Highlighter over quotes */
  highlight: string;
  /** Why it fits (Gemini, Spanish) */
  reason?: string;
  /** 'clips': not a saved design — the Viral Clips' own design dressing their graphics (never saved in a documentary) */
  source?: 'gemini' | 'hand' | 'clips';
}

/** What a documentary saves (doc.docGraphicsDesign). `original: true` = today's look chosen on purpose. */
export interface SavedDocGraphicsDesign extends Partial<DocGraphicsDesign> {
  original?: boolean;
  /** ms; the newer copy wins when two pages save the same documentary */
  editedAt?: number;
}

/** Today's look written as a design (the hand panel starts from it) */
export const CLASSIC_DOC_GRAPHICS_DESIGN: DocGraphicsDesign = {
  posterFont: 'league_gothic',
  textFont: 'georgia',
  nameFont: 'courier_new',
  accent: DOC_GRAPHIC_COLORS.dateGold,
  paper: DOC_GRAPHIC_COLORS.paper,
  tape: DOC_GRAPHIC_COLORS.tape,
  mark: DOC_GRAPHIC_COLORS.redInk,
  highlight: DOC_GRAPHIC_COLORS.marker,
};

export const DOC_GRAPHICS_COLOR_FIELDS: Array<{ key: 'accent' | 'paper' | 'tape' | 'mark' | 'highlight'; label: string; hint: string }> = [
  { key: 'accent', label: 'Destacado', hint: 'Fechas, marco de la tesis, rutas del mapa y segunda línea de las etiquetas de nombre' },
  { key: 'paper', label: 'Papel', hint: 'Tarjetas de cita' },
  { key: 'tape', label: 'Cinta', hint: 'Etiquetas de nombre y panel de la tesis (siempre oscura)' },
  { key: 'mark', label: 'Tinta', hint: 'Círculos, tachones, sellos y la línea que señala a la persona' },
  { key: 'highlight', label: 'Resaltador', hint: 'Subrayado de las citas' },
];

/** Ready-made colour sets for the hand panel */
export const DOC_GRAPHICS_PALETTES: Array<{ id: string; label: string; accent: string; paper: string; tape: string; mark: string; highlight: string }> = [
  { id: 'parchment_blood', label: 'Pergamino y sangre', accent: '#E8C27A', paper: '#EFE0BF', tape: '#1E120C', mark: '#B3261E', highlight: '#F2B6A0' },
  { id: 'marble_laurel', label: 'Mármol y laurel', accent: '#D4AF37', paper: '#F3F0E8', tape: '#1C1C22', mark: '#8E2C2C', highlight: '#E9D98B' },
  { id: 'jade_obsidian', label: 'Jade y obsidiana', accent: '#3FD0A0', paper: '#EAF2E3', tape: '#0E1A16', mark: '#C2402B', highlight: '#9FE6C8' },
  { id: 'desert_sun', label: 'Arena y sol', accent: '#F4A43A', paper: '#F5E3B8', tape: '#22160A', mark: '#B5381F', highlight: '#FFD27A' },
  { id: 'sea_brass', label: 'Mar y latón', accent: '#E0B04F', paper: '#EDE6D2', tape: '#0D1B26', mark: '#C23B2E', highlight: '#A9DDF2' },
  { id: 'steel_ember', label: 'Acero y brasa', accent: '#FF7A3D', paper: '#E6E3DC', tape: '#15181C', mark: '#D9341C', highlight: '#FFB37A' },
  { id: 'deco_night', label: 'Latón y azul noche', accent: '#E9C46A', paper: '#F4EBD3', tape: '#0E1630', mark: '#C0392B', highlight: '#9CC3FF' },
  { id: 'soviet', label: 'Rojo y crema', accent: '#FF4B3A', paper: '#F3E8D2', tape: '#1A0F0E', mark: '#D71E1E', highlight: '#FFD166' },
  { id: 'lab_green', label: 'Blanco y verde', accent: '#5BE38D', paper: '#F2F6F0', tape: '#0F1A14', mark: '#D63A3A', highlight: '#B8F2C9' },
  { id: 'ice', label: 'Hielo', accent: '#8AD7FF', paper: '#EEF6FA', tape: '#0E1820', mark: '#D3423A', highlight: '#BFE9FF' },
  { id: 'sepia', label: 'Sepia', accent: '#D9A066', paper: '#EEDDC0', tape: '#1F1610', mark: '#9C3B26', highlight: '#F0C98C' },
];

// --- Colour helpers ------------------------------------------------------------------------------------

function parseHex(raw: unknown): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(raw || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const toHex = (c: [number, number, number]) =>
  `#${c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
function mix(a: string, b: string, t: number): string {
  const x = parseHex(a) || [0, 0, 0];
  const y = parseHex(b) || [0, 0, 0];
  return toHex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}
export function docGraphicLuminance(hex: string): number {
  const c = parseHex(hex) || [0, 0, 0];
  const lin = c.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}
/** Moves `hex` toward `to` in small steps until `ok` holds (or it gets there). */
function pushUntil(hex: string, to: string, ok: (h: string) => boolean): string {
  let h = hex;
  for (let i = 0; i < 20 && !ok(h); i++) h = mix(h, to, 0.12);
  return h;
}

// --- Normalising ---------------------------------------------------------------------------------------

// Compared without spaces, dashes or underscores (the block's cleaning drops underscores: "trade_winds" → "tradewinds")
const fontKey = (v: unknown) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const pickFont = (raw: unknown, role: DocGraphicsFontRole, inClips = false): string => {
  const k = fontKey(raw);
  const hit = k
    ? DOC_GRAPHICS_FONTS.filter((f) => docGraphicsFontTakesRole(f, role, inClips)).find((f) => fontKey(f.id) === k || fontKey(f.label) === k || fontKey(f.ass) === k)
    : undefined;
  return hit ? hit.id : CLASSIC_FONT_ID[role];
};
const pickColor = (raw: unknown, fallback: string) => (parseHex(raw) ? toHex(parseHex(raw)!) : fallback.toUpperCase());

/**
 * A valid design from anything (Gemini's answer, a saved copy, the hand panel), or null. Colours are kept readable:
 * the paper light, the tape dark, the accent / highlight / mark bright enough over moving video.
 */
export function normalizeDocGraphicsDesign(raw: any): DocGraphicsDesign | null {
  if (!raw || typeof raw !== 'object' || raw.original) return null;
  if (!raw.posterFont && !raw.textFont && !raw.nameFont && !raw.accent && !raw.paper) return null;
  const C = CLASSIC_DOC_GRAPHICS_DESIGN;
  // The clips' own accent is kept as it is (it already stands over moving video in their title): made paler here,
  // the dates would not be the title's colour
  const accent = pushUntil(pickColor(raw.accent, C.accent), '#FFFFFF', (h) => docGraphicLuminance(h) >= (raw.source === 'clips' ? 0.1 : 0.3));
  const paper = pushUntil(pickColor(raw.paper, C.paper), '#FFFFFF', (h) => docGraphicLuminance(h) >= 0.6);
  const tape = pushUntil(pickColor(raw.tape, C.tape), '#000000', (h) => docGraphicLuminance(h) <= 0.04);
  const mark = pushUntil(pickColor(raw.mark, C.mark), '#FFFFFF', (h) => docGraphicLuminance(h) >= 0.08);
  const highlight = pushUntil(pickColor(raw.highlight, C.highlight), '#FFFFFF', (h) => docGraphicLuminance(h) >= 0.4);
  const reason = String(raw.reason || '').trim().slice(0, 300);
  return {
    posterFont: pickFont(raw.posterFont, 'poster', raw.source === 'clips'),
    textFont: pickFont(raw.textFont, 'text', raw.source === 'clips'),
    nameFont: pickFont(raw.nameFont, 'name', raw.source === 'clips'),
    accent,
    paper,
    tape,
    mark,
    highlight,
    ...(reason ? { reason } : {}),
    ...(raw.source === 'gemini' || raw.source === 'hand' || raw.source === 'clips' ? { source: raw.source } : {}),
  };
}

/** The design a documentary uses (null: today's look) */
export function docGraphicsDesignOf(doc: { docGraphicsDesign?: SavedDocGraphicsDesign | null } | null | undefined): DocGraphicsDesign | null {
  return normalizeDocGraphicsDesign(doc?.docGraphicsDesign);
}

/** What makes two designs the same combination (colours rounded, so near-identical tones count as equal). */
export function docGraphicsDesignSignature(d: DocGraphicsDesign | null): string {
  const x = d || CLASSIC_DOC_GRAPHICS_DESIGN;
  const q = (hex: string) => (parseHex(hex) || [0, 0, 0]).map((v) => Math.round(v / 32)).join('.');
  return [x.posterFont, x.textFont, x.nameFont, q(x.accent), q(x.paper), q(x.tape), q(x.mark), q(x.highlight)].join('|');
}

/** The design, changed just enough (the name-tag font, then the text font) not to repeat another documentary's. */
export function makeDocGraphicsDesignUnique(
  d: DocGraphicsDesign,
  usedSignatures: string[]
): { design: DocGraphicsDesign; changed: boolean } {
  const used = new Set(usedSignatures);
  if (!used.has(docGraphicsDesignSignature(d))) return { design: d, changed: false };
  for (const tf of [d.textFont, ...docGraphicsFontsFor('text').map((f) => f.id)]) {
    for (const nf of docGraphicsFontsFor('name').map((f) => f.id)) {
      const c = { ...d, textFont: tf, nameFont: nf };
      if (!used.has(docGraphicsDesignSignature(c))) return { design: c, changed: true };
    }
  }
  return { design: d, changed: false };
}

/** Every documentary's combination, the classic look counting for those without a design. */
export function usedDocGraphicsSignatures(docs: Array<{ id?: string; docGraphicsDesign?: any }>, exceptDocId?: string): string[] {
  return (Array.isArray(docs) ? docs : [])
    .filter((d) => d && d.id !== exceptDocId)
    .map((d) => docGraphicsDesignSignature(normalizeDocGraphicsDesign(d.docGraphicsDesign)));
}

/** Newer edit wins; a copy without the field keeps the other's (an older page must not erase it). */
export function mergeDocGraphicsDesign(a: SavedDocGraphicsDesign | null | undefined, b: SavedDocGraphicsDesign | null | undefined): SavedDocGraphicsDesign | undefined {
  const okA = a && typeof a === 'object' ? a : null;
  const okB = b && typeof b === 'object' ? b : null;
  if (!okA) return okB || undefined;
  if (!okB) return okA;
  return (Number(okB.editedAt) || 0) > (Number(okA.editedAt) || 0) ? okB : okA;
}

// --- Palette and fonts in use ----------------------------------------------------------------------------

/** Every colour of the painters for a design (exactly the classic set without one). */
export function docGraphicPalette(d: DocGraphicsDesign | null | undefined): DocGraphicPalette {
  if (!d) return DOC_GRAPHIC_COLORS;
  const tapeText = mix(d.paper, '#FFFFFF', 0.3);
  return {
    ...DOC_GRAPHIC_COLORS,
    dateGold: d.accent,
    route: mix(d.accent, '#000000', 0.08),
    routeDot: d.accent,
    paper: d.paper,
    paperEdge: mix(d.paper, '#000000', 0.2),
    ink: mix(d.paper, '#000000', 0.84),
    inkSoft: mix(d.paper, '#000000', 0.6),
    marker: d.highlight,
    redInk: d.mark,
    stampInk: mix(d.mark, '#000000', 0.08),
    tape: d.tape,
    tapeText,
    // Second line of the name tags in the design's other colour (user, 2026-12-12: "la segunda línea en el otro
    // color"): the accent itself, only made paler when it would be too dark to read in small letters on the tape
    tapeRole: pushUntil(d.accent, '#FFFFFF', (h) => (docGraphicLuminance(h) + 0.05) / (docGraphicLuminance(d.tape) + 0.05) >= 3),
    thesisPanel: mix(d.tape, '#000000', 0.3),
  };
}

const CLASSIC_VALUE_TO_KEY: Map<string, DocGraphicColorKey> = (() => {
  const m = new Map<string, DocGraphicColorKey>();
  (Object.keys(DOC_GRAPHIC_COLORS) as DocGraphicColorKey[]).forEach((k) => {
    const v = DOC_GRAPHIC_COLORS[k].toLowerCase();
    if (!m.has(v)) m.set(v, k);
  });
  return m;
})();

/** A layout colour (always one of the classic values) in the design's palette. */
export function mapDocGraphicColor(color: string, palette: DocGraphicPalette): string {
  if (palette === DOC_GRAPHIC_COLORS) return color;
  const k = CLASSIC_VALUE_TO_KEY.get(String(color || '').toLowerCase());
  return k ? palette[k] : color;
}

/** The font a role uses in a design (the classic one without a design). */
export function docGraphicFontForRole(role: DocGraphicsFontRole, d: DocGraphicsDesign | null | undefined): DocGraphicsFontDef {
  const id = d ? (role === 'poster' ? d.posterFont : role === 'text' ? d.textFont : d.nameFont) : CLASSIC_FONT_ID[role];
  return docGraphicsFontById(id) || docGraphicsFontById(CLASSIC_FONT_ID[role])!;
}

/** Size factor of a font in a role: its capitals as tall as the classic font's, a little smaller when much wider. */
export function docGraphicFontScale(role: DocGraphicsFontRole, f: DocGraphicsFontDef): number {
  const ref = docGraphicsFontById(CLASSIC_FONT_ID[role])!;
  if (f.id === ref.id) return 1;
  const w = (x: DocGraphicsFontDef) => (role === 'poster' ? x.wUp : x.wMix) / x.capEm;
  const rel = w(f) / w(ref);
  const s = (ref.capEm / f.capEm) * (rel > 1 ? Math.pow(rel, -0.5) : 1);
  // Name tags never come out smaller than the classic ones: every name font is narrower than Courier New, and
  // matching its cap height shrank them back to their old size (user, 12/06/2026: "se quedaron pequeños")
  if (role === 'name') return Math.max(1, Math.min(1.35, s));
  // Written mostly in small letters, the row looks smaller than one in capitals: the clips' title grows such
  // fonts by the same 16 %
  if (role === 'poster' && f.posterCase === 'capitalized') return Math.max(0.55, Math.min(1.35, s * 1.16));
  return Math.max(0.55, Math.min(1.35, s));
}

/** The font a layout row (role name + size) is drawn with in a design, and its real size. */
export function resolveDocGraphicFont(
  roleFont: DocGraphicFontName | string,
  px: number,
  d: DocGraphicsDesign | null | undefined
): { font: DocGraphicsFontDef; px: number } {
  const role = ROLE_OF_CLASSIC_FONT[roleFont as DocGraphicFontName];
  if (!role) {
    const direct = docGraphicsFontByAss(String(roleFont));
    return { font: direct || docGraphicsFontById('georgia')!, px };
  }
  const font = docGraphicFontForRole(role, d);
  return { font, px: px * docGraphicFontScale(role, font) };
}

/**
 * Wraps a measure that knows real family names so the layouts (which speak in roles) measure with the design's
 * fonts. Without a design the measure is returned untouched.
 */
export function withDocGraphicsDesignMeasure(
  base: (text: string, family: string, px: number) => number,
  d: DocGraphicsDesign | null | undefined
): DocGraphicMeasure {
  if (!d) return base as DocGraphicMeasure;
  const measure: DocGraphicMeasure = (text, roleFont, px) => {
    const r = resolveDocGraphicFont(roleFont, px, d);
    return base(text, r.font.ass, r.px);
  };
  if (docGraphicFontForRole('poster', d).posterCase === 'capitalized') measure.posterCase = 'capitalized';
  return measure;
}

/**
 * The rough measure the graphics' placement uses (same on the page and in the export): the classic formula for the
 * classic fonts, each font's own average width for the others.
 */
export function approxDocGraphicsMeasure(d: DocGraphicsDesign | null | undefined): DocGraphicMeasure {
  const classic: DocGraphicMeasure = (text, font, px) =>
    Array.from(String(text || '')).length * px * (String(font).includes('League') ? 0.42 : 0.56);
  if (!d) return classic;
  return (text, roleFont, px) => {
    const role = ROLE_OF_CLASSIC_FONT[roleFont as DocGraphicFontName];
    const r = resolveDocGraphicFont(roleFont, px, d);
    if (!role || r.font.id === CLASSIC_FONT_ID[role]) return classic(text, roleFont, px);
    return Array.from(String(text || '')).length * r.px * (role === 'poster' ? r.font.wUp : r.font.wMix) * 1.05;
  };
}

// --- Gemini ------------------------------------------------------------------------------------------

/** The DESIGN line Gemini writes in the Stage 8 on-screen graphics block. */
export function docGraphicsDesignRequestLines(): { format: string; rules: string } {
  const list = (role: DocGraphicsFontRole) =>
    docGraphicsFontsFor(role)
      .map((f) => `${f.id} (${f.mood})`)
      .join('; ');
  return {
    format:
      'DESIGN | <posterFont id> | <textFont id> | <nameFont id> | <accent #RRGGBB> | <paper #RRGGBB> | <tape #RRGGBB> | <mark #RRGGBB> | <highlight #RRGGBB> | <one sentence in Neutral Spanish saying why this design fits this documentary>',
    rules:
      `Write exactly ONE DESIGN line (first line of the block): the look of ALL this documentary's on-screen graphics, chosen from THIS documentary's era, place, story and mood so it belongs to it and to no other (e.g. stone-carved letters with jade and obsidian tones for the Aztec world, sea-chart letters with brass and navy tones for Spanish fleets, art-deco letters with brass and midnight blue for 1930s New York). Use ONLY these ids. posterFont (dates, big words, stamps): ${list('poster')}. textFont (place names, quotes; must read easily in a sentence): ${list('text')}. nameFont (name tags): ${list('name')}.` +
      ' Colours are free #RRGGBB values from the documentary\'s own world (materials, landscape, flags, art): accent (dates, map routes; light or strongly saturated, it is shown over moving video), paper (the quote cards; light), tape (the name tags and the thesis panel; very dark), mark (the red-pen circles, strike lines and stamps; strong), highlight (the highlighter over quotes; light).',
  };
}

/** Gemini's whole answer to a design order: the first "DESIGN | …" line, as a raw design (normalised later), or null. */
export function parseDocGraphicsDesignAnswer(text: string): any | null {
  const line = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s>*#`_-]+/, '').trim())
    .find((l) => /^DESIGN\s*\|/i.test(l));
  if (!line) return null;
  const parts = line.split('|').map((p) => p.replace(/[*`]/g, '').replace(/^["«“]+|["»”]+$/g, '').trim());
  return parseDocGraphicsDesignLine(parts);
}

/** The DESIGN line of the block as a raw design (normalised later), or null. */
export function parseDocGraphicsDesignLine(parts: string[]): any | null {
  if ((parts[0] || '').toUpperCase() !== 'DESIGN' || parts.length < 9) return null;
  return {
    posterFont: parts[1],
    textFont: parts[2],
    nameFont: parts[3],
    accent: parts[4],
    paper: parts[5],
    tape: parts[6],
    mark: parts[7],
    highlight: parts[8],
    reason: parts[9] || '',
    source: 'gemini',
  };
}
