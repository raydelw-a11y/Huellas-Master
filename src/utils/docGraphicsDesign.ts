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
import {
  VIRAL_CAPTION_ANIMS,
  VIRAL_CAPTION_EDGES,
  VIRAL_OUTLINES,
  VIRAL_SHADOWS,
  VIRAL_TEXTURES,
  VIRAL_TITLE_ANIMS,
  VIRAL_TITLE_SHRINKS,
  type ViralCaptionAnim,
  type ViralCaptionEdge,
  type ViralOutline,
  type ViralShadow,
  type ViralTexture,
  type ViralTitleAnim,
  type ViralTitleShrink,
} from './viralStyle';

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
  D('league_gothic', 'League Gothic', 'League Gothic', 'LeagueGothic.ttf', { heightRatio: 1.3015, ascentRatio: 1.0515, capEm: 0.7386, wUp: 0.3137, wMix: 0.26 }, ['poster', 'text'], 'tall condensed film-poster capitals; neutral, any era'),
  D('georgia', 'Georgia', 'Georgia', 'Georgia-Bold.ttf', { heightRatio: 1.1362, ascentRatio: 0.917, capEm: 0.6929, wUp: 0.6643, wMix: 0.5163 }, ['text'], 'classic bookish serif; neutral, any era', { bold: true, webFile: undefined }),
  D('courier_new', 'Courier New', 'Courier New', '/System/Library/Fonts/Supplemental/Courier New Bold.ttf', { heightRatio: 1.1328, ascentRatio: 0.8325, capEm: 0.5918, wUp: 0.6001, wMix: 0.6001 }, ['name'], 'plain typewriter; archives, files, any era', { bold: true, webFile: undefined }),
  // Poster letters
  D('bebas_neue', 'Bebas Neue', 'Bebas Neue', 'BebasNeue-Regular.ttf', { heightRatio: 1.3, ascentRatio: 0.95, capEm: 0.702, wUp: 0.344, wMix: 0.344 }, ['poster', 'text'], 'clean modern condensed capitals; 20th-21st century, cities, engineering'),
  D('anton', 'Anton', 'Anton', 'Anton-Regular.ttf', { heightRatio: 1.7334, ascentRatio: 1.4043, capEm: 0.8624, wUp: 0.4182, wMix: 0.3968 }, ['poster', 'text'], 'very heavy condensed headline; disasters, wars, breaking news'),
  D('staatliches', 'Staatliches', 'Staatliches', 'Staatliches-Regular.ttf', { heightRatio: 1.312, ascentRatio: 1.006, capEm: 0.6986, wUp: 0.3844, wMix: 0.3846 }, ['poster', 'text'], 'Bauhaus capitals; modern architecture, design, interwar Europe'),
  D('fjalla_one', 'Fjalla One', 'Fjalla One', 'FjallaOne-Regular.ttf', { heightRatio: 1.6162, ascentRatio: 1.3193, capEm: 0.8364, wUp: 0.4194, wMix: 0.3803 }, ['poster', 'text'], 'condensed humanist sans; nature, polar and mountain expeditions'),
  D('cinzel_decorative', 'Cinzel Decorative', 'Cinzel Decorative', 'CinzelDecorative-Bold.ttf', { heightRatio: 1.348, ascentRatio: 0.976, capEm: 0.75, wUp: 0.6201, wMix: 0.6247 }, ['poster'], 'Roman inscription capitals; Rome, Greece, ancient empires'),
  D('marcellus_sc', 'Marcellus SC', 'Marcellus SC', 'MarcellusSC-Regular.ttf', { heightRatio: 1.2539, ascentRatio: 0.9741, capEm: 0.7022, wUp: 0.5558, wMix: 0.4716 }, ['poster', 'text'], 'elegant classical Roman capitals; antiquity, Renaissance, museums'),
  D('piedra', 'Piedra', 'Piedra', 'Piedra-Regular.ttf', { heightRatio: 1.301, ascentRatio: 0.973, capEm: 0.8196, wUp: 0.5039, wMix: 0.4006 }, ['poster'], 'letters carved in stone; prehistory, Aztec, Maya, Inca'),
  D('uncial_antiqua', 'Uncial Antiqua', 'Uncial Antiqua', 'UncialAntiqua-Regular.ttf', { heightRatio: 1.3159, ascentRatio: 0.9858, capEm: 0.9343, wUp: 0.681, wMix: 0.5621 }, ['poster'], 'uncial manuscript; early Middle Ages, monasteries, Celts, Vikings'),
  D('metamorphous', 'Metamorphous', 'Metamorphous', 'Metamorphous-Regular.ttf', { heightRatio: 1.25, ascentRatio: 0.9629, capEm: 0.75, wUp: 0.6709, wMix: 0.5503 }, ['poster'], 'medieval legend lettering; myths, legends, alchemy'),
  D('trade_winds', 'Trade Winds', 'Trade Winds', 'TradeWinds-Regular.ttf', { heightRatio: 1.4531, ascentRatio: 0.9951, capEm: 0.7956, wUp: 0.6649, wMix: 0.519 }, ['poster'], 'old sea-chart lettering; navigation, sea voyages, the Caribbean'),
  D('old_standard', 'Old Standard', 'Old Standard TT', 'OldStandard-Bold.ttf', { heightRatio: 1.23, ascentRatio: 0.948, capEm: 0.7165, wUp: 0.6395, wMix: 0.4494 }, ['poster', 'text'], '19th-century scientific book type; science, medicine, inventions', { bold: true }),
  D('abril_fatface', 'Abril Fatface', 'Abril Fatface', 'AbrilFatface-Regular.ttf', { heightRatio: 1.349, ascentRatio: 1.058, capEm: 0.7015, wUp: 0.5833, wMix: 0.4611 }, ['poster'], 'heavy elegant 19th-century headline; press, high society'),
  D('playfair', 'Playfair Display', 'Playfair Display', 'PlayfairDisplay-Bold.ttf', { heightRatio: 1.41, ascentRatio: 1.159, capEm: 0.7085, wUp: 0.5969, wMix: 0.4612 }, ['poster', 'text'], 'editorial serif; political history, biographies', { bold: true }),
  D('yeseva_one', 'Yeseva One', 'Yeseva One', 'YesevaOne-Regular.ttf', { heightRatio: 1.389, ascentRatio: 1.079, capEm: 0.7014, wUp: 0.6052, wMix: 0.5092 }, ['poster', 'text'], 'serif with character; royalty, belle époque'),
  D('rye', 'Rye', 'Rye', 'Rye-Regular.ttf', { heightRatio: 1.25, ascentRatio: 0.9863, capEm: 0.7688, wUp: 0.6377, wMix: 0.5302 }, ['poster'], 'Wild West poster; 19th-century America, gold rush, railroads'),
  D('sancreek', 'Sancreek', 'Sancreek', 'Sancreek-Regular.ttf', { heightRatio: 1.3877, ascentRatio: 1.0273, capEm: 0.791, wUp: 0.4941, wMix: 0.4552 }, ['poster'], 'ornate tuscan woodtype; circus, fairs, 19th-century shows'),
  D('ultra', 'Ultra', 'Ultra', 'Ultra-Regular.ttf', { heightRatio: 1.2827, ascentRatio: 1.0088, capEm: 0.7215, wUp: 0.7245, wMix: 0.6305 }, ['poster'], 'fat slab woodtype; old newspapers, frontier towns'),
  D('alfa_slab', 'Alfa Slab One', 'Alfa Slab One', 'AlfaSlabOne-Regular.ttf', { heightRatio: 1.565, ascentRatio: 1.238, capEm: 0.7825, wUp: 0.6761, wMix: 0.5349 }, ['poster', 'text'], 'heavy slab; industry, construction, machines'),
  D('limelight', 'Limelight', 'Limelight', 'Limelight-Regular.ttf', { heightRatio: 1.2173, ascentRatio: 0.9102, capEm: 0.703, wUp: 0.5901, wMix: 0.534 }, ['poster'], 'art deco marquee; 1920s-30s, skyscrapers, jazz age'),
  D('righteous', 'Righteous', 'Righteous', 'Righteous-Regular.ttf', { heightRatio: 1.2417, ascentRatio: 0.9849, capEm: 0.7047, wUp: 0.5744, wMix: 0.4693 }, ['poster', 'text'], 'rounded deco; 1930s-70s design, pop culture'),
  D('kelly_slab', 'Kelly Slab', 'Kelly Slab', 'KellySlab-Regular.ttf', { heightRatio: 1.212, ascentRatio: 0.962, capEm: 0.7514, wUp: 0.5482, wMix: 0.4454 }, ['poster', 'text'], 'geometric constructivist slab; revolutions, avant-garde 1910s-30s'),
  D('germania_one', 'Germania One', 'Germania One', 'GermaniaOne-Regular.ttf', { heightRatio: 1.161, ascentRatio: 0.911, capEm: 0.714, wUp: 0.4397, wMix: 0.3861 }, ['poster'], 'angular German lettering; Prussia, Germany, central Europe'),
  D('ruslan_display', 'Ruslan Display', 'Ruslan Display', 'RuslanDisplay-Regular.ttf', { heightRatio: 1.101, ascentRatio: 0.704, capEm: 0.501, wUp: 0.6208, wMix: 0.6209 }, ['poster'], 'old Slavic lettering; tsarist Russia, eastern Europe'),
  D('russo_one', 'Russo One', 'Russo One', 'RussoOne-Regular.ttf', { heightRatio: 1.205, ascentRatio: 0.926, capEm: 0.7019, wUp: 0.6176, wMix: 0.515 }, ['poster', 'text'], 'technical Soviet-style sans; space race, Cold War, technology'),
  D('special_elite', 'Special Elite', 'Special Elite', 'SpecialElite-Regular.ttf', { heightRatio: 1, ascentRatio: 0.7031, capEm: 0.71, wUp: 0.5504, wMix: 0.5252 }, ['poster', 'text'], 'worn typewriter; espionage, secret files, 20th-century wars'),
  D('black_ops', 'Black Ops One', 'Black Ops One', 'BlackOpsOne-Regular.ttf', { heightRatio: 1.4263, ascentRatio: 1.0898, capEm: 0.649, wUp: 0.6194, wMix: 0.5452 }, ['poster'], 'military stencil; modern armies, operations, weapons'),
  D('stardos_stencil', 'Stardos Stencil', 'Stardos Stencil', 'StardosStencil-Bold.ttf', { heightRatio: 1.3794, ascentRatio: 0.9736, capEm: 0.6966, wUp: 0.5842, wMix: 0.4675 }, ['poster'], 'serif stencil on crates; world wars, shipping, expeditions', { bold: true }),
  D('graduate', 'Graduate', 'Graduate', 'Graduate-Regular.ttf', { heightRatio: 1.313, ascentRatio: 1.033, capEm: 0.7517, wUp: 0.5922, wMix: 0.5922 }, ['poster'], 'college slab; sports, universities, 20th-century USA'),
  D('bowlby_sc', 'Bowlby One SC', 'Bowlby One SC', 'BowlbyOneSC-Regular.ttf', { heightRatio: 1.5254, ascentRatio: 1.0977, capEm: 0.7589, wUp: 0.6577, wMix: 0.5978 }, ['poster', 'text'], 'thick poster capitals; 1950s-70s, big bold stories'),
  D('archivo_black', 'Archivo Black', 'Archivo Black', 'ArchivoBlack-Regular.ttf', { heightRatio: 1.347, ascentRatio: 1.035, capEm: 0.6903, wUp: 0.6774, wMix: 0.5466 }, ['poster', 'text'], 'heavy grotesque; contemporary topics, science, economy'),
  D('permanent_marker', 'Permanent Marker', 'Permanent Marker', 'PermanentMarker-Regular.ttf', { heightRatio: 1.4268, ascentRatio: 1.1094, capEm: 0.7562, wUp: 0.6154, wMix: 0.5251 }, ['poster'], 'marker pen; crime, unsolved cases, street stories'),
  // Text letters
  D('zilla_slab', 'Zilla Slab', 'Zilla Slab', 'ZillaSlab-Bold.ttf', { heightRatio: 1.2, ascentRatio: 0.944, capEm: 0.651, wUp: 0.5629, wMix: 0.4368 }, ['text'], 'readable slab serif; reports, industry, 20th century', { bold: true }),
  D('im_fell', 'IM Fell English', 'IM FELL English SC', 'IMFeENsc28P.ttf', { heightRatio: 1.2686, ascentRatio: 0.9053, capEm: 0.6819, wUp: 0.6286, wMix: 0.4387 }, ['poster', 'text'], 'worn 17th-century printing type; exploration, pirates, 1500s-1700s', { posterCase: 'capitalized' }),
  D('almendra', 'Almendra', 'Almendra', 'Almendra-Bold.ttf', { heightRatio: 1.296, ascentRatio: 0.951, capEm: 0.6707, wUp: 0.5206, wMix: 0.4345 }, ['poster', 'text'], 'Spanish calligraphic hand; Golden Age, conquest, viceroyalties', { bold: true, posterCase: 'capitalized' }),
  D('barlow_condensed', 'Barlow Condensed', 'Barlow Condensed ExtraBold', 'BarlowCondensed-ExtraBold.ttf', { heightRatio: 1.349, ascentRatio: 1.075, capEm: 0.7015, wUp: 0.4212, wMix: 0.3696 }, ['text'], 'condensed technical sans; engineering, transport, modern era'),
  // Letters that came from the Viral Clips designs (measured from their TTF files, 12/12/2026). Since the Etapa 12
  // (12/13/2026) every letter is shared: any poster letter can be the clips' title, any text letter their captions
  D('pirata_one', 'Pirata One', 'Pirata One', 'PirataOne-Regular.ttf', { heightRatio: 1.285, ascentRatio: 1.006, capEm: 0.8031, wUp: 0.376, wMix: 0.3491 }, ['poster'], 'readable blackletter; medieval Europe, castles, plague, crusades', { posterCase: 'capitalized' }),
  D('caesar_dressing', 'Caesar Dressing', 'Caesar Dressing', 'CaesarDressing-Regular.ttf', { heightRatio: 1.2188, ascentRatio: 0.9932, capEm: 0.7435, wUp: 0.4773, wMix: 0.4368 }, ['poster'], 'rough hand-cut Greek/Roman letters; mythology, gladiators'),
  D('arial_black', 'Arial Black', 'Arial Black', '/System/Library/Fonts/Supplemental/Arial Black.ttf', { heightRatio: 1.4102, ascentRatio: 1.1006, capEm: 0.7192, wUp: 0.684, wMix: 0.5459 }, ['text'], 'the classic heavy caption letter; any era', { bold: true, webFile: undefined }),
  D('poppins_black', 'Poppins Black', 'Poppins Black', 'Poppins-Black.ttf', { heightRatio: 1.762, ascentRatio: 1.135, capEm: 0.7092, wUp: 0.5985, wMix: 0.5214 }, ['text'], 'geometric, modern and friendly; 20th-21st century'),
  D('passion_one', 'Passion One', 'Passion One Black', 'PassionOne-Black.ttf', { heightRatio: 1.101, ascentRatio: 0.835, capEm: 0.6248, wUp: 0.5174, wMix: 0.4336 }, ['text'], 'compact and punchy; action, sport'),
  D('lilita_one', 'Lilita One', 'Lilita One', 'LilitaOne-Regular.ttf', { heightRatio: 1.143, ascentRatio: 0.923, capEm: 0.7029, wUp: 0.5305, wMix: 0.42 }, ['text'], 'soft rounded, warm; everyday life'),
  D('titan_one', 'Titan One', 'Titan One', 'TitanOne-Regular.ttf', { heightRatio: 1.145, ascentRatio: 0.97, capEm: 0.7128, wUp: 0.6098, wMix: 0.5351 }, ['text'], 'very round and bold; light stories'),
  D('paytone_one', 'Paytone One', 'Paytone One', 'PaytoneOne-Regular.ttf', { heightRatio: 1.63, ascentRatio: 1.25, capEm: 0.6887, wUp: 0.5828, wMix: 0.5119 }, ['text'], 'rounded sans, clear; modern era'),
  D('changa_one', 'Changa One', 'Changa One', 'ChangaOne-Regular.ttf', { heightRatio: 1.062, ascentRatio: 0.882, capEm: 0.6292, wUp: 0.5148, wMix: 0.4466 }, ['text'], 'squared, strong; industry, modern era'),
];

export const docGraphicsFontById = (id: string | undefined | null): DocGraphicsFontDef | undefined =>
  DOC_GRAPHICS_FONTS.find((f) => f.id === id);
export const docGraphicsFontByAss = (ass: string | undefined | null): DocGraphicsFontDef | undefined =>
  DOC_GRAPHICS_FONTS.find((f) => f.ass === ass);
export const docGraphicsFontsFor = (role: DocGraphicsFontRole): DocGraphicsFontDef[] =>
  DOC_GRAPHICS_FONTS.filter((f) => f.roles.includes(role === 'name' ? 'text' : role));
/** True when a font can draw a role (the name tags take the text letters since 12/13/2026) */
export const docGraphicsFontTakesRole = (f: DocGraphicsFontDef | undefined, role: DocGraphicsFontRole, _inClips = false): boolean =>
  Boolean(f && (f.roles.includes(role === 'name' ? 'text' : role) || (role === 'name' && f.roles.includes('name'))));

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

/**
 * How the title and the captions of the Viral Clips and trailers are drawn (Etapa 12, 12/13/2026: one design per
 * documentary; these used to be a separate Viral Clips design).
 */
export interface DocDesignLook {
  texture: ViralTexture;
  /** 0–100 */
  textureAmount: number;
  outline: ViralOutline;
  shadow: ViralShadow;
  titleAnimation: ViralTitleAnim;
  titleShrink: ViralTitleShrink;
  captionAnimation: ViralCaptionAnim;
  captionEdge: ViralCaptionEdge;
}
export const DEFAULT_DOC_DESIGN_LOOK: DocDesignLook = {
  texture: 'none',
  textureAmount: 0,
  outline: 'thin',
  shadow: 'soft',
  titleAnimation: 'fade',
  titleShrink: 'glide',
  captionAnimation: 'highlight',
  captionEdge: 'classic',
};

/** How the 16:9 graphics come in (Etapa 12; before 12/13/2026 the same for every documentary: the classic one). */
export type DocTextMotion = 'type' | 'fast_type' | 'words' | 'fade';
export type DocMarkMotion = 'pen' | 'quick' | 'slow';
export type DocStampMotion = 'drop' | 'press' | 'fade';
export type DocFadeMotion = 'soft' | 'slow' | 'cut';
export type DocRouteMotion = 'normal' | 'quick' | 'slow';
export interface DocGraphicsMotion {
  /** Names, dates and the thesis answer: typed, typed fast, word by word, or the whole line at once */
  text: DocTextMotion;
  /** Pen strokes (circles, strike lines, the date's rule, the highlighter, the name tag's pointer) */
  marks: DocMarkMotion;
  /** Stamps: drop and shake, pressed down, or simply appear */
  stamp: DocStampMotion;
  /** How every graphic appears and leaves */
  fade: DocFadeMotion;
  /** The journey drawn on the map */
  route: DocRouteMotion;
}
export const CLASSIC_GRAPHICS_MOTION: DocGraphicsMotion = { text: 'type', marks: 'pen', stamp: 'drop', fade: 'soft', route: 'normal' };
type MotionOption<T extends string> = { id: T; label: string; mood: string };
export const DOC_GRAPHICS_MOTION_OPTIONS: {
  text: MotionOption<DocTextMotion>[];
  marks: MotionOption<DocMarkMotion>[];
  stamp: MotionOption<DocStampMotion>[];
  fade: MotionOption<DocFadeMotion>[];
  route: MotionOption<DocRouteMotion>[];
} = {
  text: [
    { id: 'type', label: 'Máquina de escribir', mood: 'letters typed one by one; archives, investigations, any era' },
    { id: 'fast_type', label: 'Máquina rápida', mood: 'letters typed twice as fast; action, modern era' },
    { id: 'words', label: 'Palabra a palabra', mood: 'whole words appear one after another; narrative, calm' },
    { id: 'fade', label: 'Aparece entero', mood: 'the whole line fades in; solemn, ancient history' },
  ],
  marks: [
    { id: 'pen', label: 'Trazo de pluma', mood: 'a pen stroke at writing speed' },
    { id: 'quick', label: 'Trazo rápido', mood: 'a quick, energetic stroke; action, war' },
    { id: 'slow', label: 'Trazo lento', mood: 'a slow, careful stroke; contemplative' },
  ],
  stamp: [
    { id: 'drop', label: 'Cae y tiembla', mood: 'the stamp drops, lands and shakes; impact' },
    { id: 'press', label: 'Se imprime', mood: 'the stamp is pressed down softly; documents, offices' },
    { id: 'fade', label: 'Aparece', mood: 'the stamp fades in; calm' },
  ],
  fade: [
    { id: 'soft', label: 'Fundido suave', mood: 'short soft fade in and out' },
    { id: 'slow', label: 'Fundido lento', mood: 'long gentle fade; solemn' },
    { id: 'cut', label: 'Corte seco', mood: 'almost no fade; sharp, modern' },
  ],
  route: [
    { id: 'normal', label: 'Normal', mood: 'the journey at its usual pace' },
    { id: 'quick', label: 'Rápido', mood: 'a quick journey' },
    { id: 'slow', label: 'Lento', mood: 'a slow, long journey; sea voyages, exoduses' },
  ],
};

/** What belongs to one format only (sizes and the like): changed in its part of the Etapa 12 without touching the others. */
export interface DocDesignFormats {
  /** 16:9: size of the name tags (1 = the usual one) */
  wide: { nameTagScale: number };
  /** Viral Clips: size of the captions (1 = the documentary's 9:16 size; 1.3 = «XL Viral», the usual one) */
  clips: { captionScale: number };
  /** Trailers: one word per caption (the usual) or two, the captions' size and the black cards' letters' size */
  trailer: { oneWord: boolean; captionScale: number; cardScale: number };
}
export const DEFAULT_DOC_DESIGN_FORMATS: DocDesignFormats = {
  wide: { nameTagScale: 1 },
  clips: { captionScale: 1.3 },
  trailer: { oneWord: true, captionScale: 1.3, cardScale: 1 },
};

/**
 * The documentary's ONE design (Etapa 12, user 12/13/2026): the only source of the look of its 16:9 video, its
 * Viral Clips and its trailers. Letters and colours are the same everywhere, with no automatic replacements.
 */
export interface DocGraphicsDesign {
  /** Poster letters: dates, the thesis answer, stamps, the clips' and trailers' title, the black cards, the years */
  posterFont: string;
  /** Text letters: places, quotes, name tags, and the captions of the clips and trailers */
  textFont: string;
  /** Always the text letters (kept for the layouts, which speak of a name-tag role) */
  nameFont: string;
  /** «Destacado»: dates, the thesis frame, map routes, the title's last line, the word being said, the years */
  accent: string;
  /** «Papel»: quote cards, the title, the captions, the black cards */
  paper: string;
  /** «Cinta»: name tags and the thesis panel (dark) */
  tape: string;
  /** «Tinta»: circles, strike lines, stamps, the name tag's pointer */
  mark: string;
  /** «Resaltador»: highlighter over quotes */
  highlight: string;
  /** Title and captions of the clips and trailers */
  look: DocDesignLook;
  /** Animations of the 16:9 graphics */
  motion: DocGraphicsMotion;
  /** What belongs to one format only */
  formats: DocDesignFormats;
  /** The padlock: the whole design is fixed (neither Gemini nor a hand change touches it) */
  locked?: boolean;
  /** Why it fits (Gemini, Spanish) */
  reason?: string;
  source?: 'gemini' | 'hand' | 'clips';
}

/** What a documentary saves (doc.docGraphicsDesign). `original: true` = no design chosen on purpose. */
export interface SavedDocGraphicsDesign extends Partial<Omit<DocGraphicsDesign, 'look' | 'motion' | 'formats'>> {
  look?: Partial<DocDesignLook>;
  motion?: Partial<DocGraphicsMotion>;
  formats?: { wide?: Partial<DocDesignFormats['wide']>; clips?: Partial<DocDesignFormats['clips']>; trailer?: Partial<DocDesignFormats['trailer']> };
  original?: boolean;
  /** ms; the newer copy wins when two pages save the same documentary */
  editedAt?: number;
}

/** Today's 16:9 look written as a design (the hand panel starts from it) */
export const CLASSIC_DOC_GRAPHICS_DESIGN: DocGraphicsDesign = {
  posterFont: 'league_gothic',
  textFont: 'georgia',
  nameFont: 'georgia',
  accent: DOC_GRAPHIC_COLORS.dateGold.toUpperCase(),
  paper: DOC_GRAPHIC_COLORS.paper.toUpperCase(),
  tape: DOC_GRAPHIC_COLORS.tape.toUpperCase(),
  mark: DOC_GRAPHIC_COLORS.redInk.toUpperCase(),
  highlight: DOC_GRAPHIC_COLORS.marker.toUpperCase(),
  look: DEFAULT_DOC_DESIGN_LOOK,
  motion: CLASSIC_GRAPHICS_MOTION,
  formats: DEFAULT_DOC_DESIGN_FORMATS,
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
const pickFont = (raw: unknown, role: DocGraphicsFontRole): string => {
  const k = fontKey(raw);
  const hit = k
    ? DOC_GRAPHICS_FONTS.filter((f) => docGraphicsFontTakesRole(f, role)).find((f) => fontKey(f.id) === k || fontKey(f.label) === k || fontKey(f.ass) === k)
    : undefined;
  return hit ? hit.id : CLASSIC_FONT_ID[role];
};
const pickColor = (raw: unknown, fallback: string) => (parseHex(raw) ? toHex(parseHex(raw)!) : fallback.toUpperCase());
const pickId = <T extends string>(raw: unknown, allowed: readonly { id: T }[], fallback: T): T => {
  const v = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return (allowed.find((a) => a.id === v)?.id as T) || fallback;
};
const clampNum = (raw: unknown, min: number, max: number, fallback: number) => {
  const n = Number(raw);
  return Number.isFinite(n) && raw !== null && raw !== '' ? Math.max(min, Math.min(max, Math.round(n * 100) / 100)) : fallback;
};

/** A complete look of the title and captions from anything (missing values: the plain one). */
export function normalizeDocDesignLook(raw: any): DocDesignLook {
  const r = raw && typeof raw === 'object' ? raw : {};
  const D = DEFAULT_DOC_DESIGN_LOOK;
  const amount = Number(r.textureAmount);
  const look: DocDesignLook = {
    texture: pickId(r.texture, VIRAL_TEXTURES, D.texture),
    textureAmount: Number.isFinite(amount) ? Math.max(0, Math.min(100, Math.round(amount > 0 && amount <= 1 ? amount * 100 : amount))) : D.textureAmount,
    outline: pickId(r.outline, VIRAL_OUTLINES, D.outline),
    shadow: pickId(r.shadow, VIRAL_SHADOWS, D.shadow),
    titleAnimation: pickId(r.titleAnimation, VIRAL_TITLE_ANIMS, D.titleAnimation),
    titleShrink: pickId(r.titleShrink, VIRAL_TITLE_SHRINKS, D.titleShrink),
    // («fill» was retired on 12/10/2026: a design that had it shows «highlight», as in the clips)
    captionAnimation: pickId(r.captionAnimation === 'fill' ? 'highlight' : r.captionAnimation, VIRAL_CAPTION_ANIMS, D.captionAnimation),
    captionEdge: pickId(r.captionEdge, VIRAL_CAPTION_EDGES, D.captionEdge),
  };
  // Letters with no edge at all cannot be read over a bright picture
  if (look.shadow === 'none' && look.outline === 'none') look.outline = 'thin';
  return look;
}

/** The graphics' animations from anything (missing values: the classic ones). */
export function normalizeDocGraphicsMotion(raw: any): DocGraphicsMotion {
  const r = raw && typeof raw === 'object' ? raw : {};
  const C = CLASSIC_GRAPHICS_MOTION;
  const O = DOC_GRAPHICS_MOTION_OPTIONS;
  return {
    text: pickId(r.text, O.text, C.text),
    marks: pickId(r.marks, O.marks, C.marks),
    stamp: pickId(r.stamp, O.stamp, C.stamp),
    fade: pickId(r.fade, O.fade, C.fade),
    route: pickId(r.route, O.route, C.route),
  };
}

/** What belongs to each format, from anything (missing values: the usual ones). */
export function normalizeDocDesignFormats(raw: any): DocDesignFormats {
  const r = raw && typeof raw === 'object' ? raw : {};
  const D = DEFAULT_DOC_DESIGN_FORMATS;
  return {
    wide: { nameTagScale: clampNum(r.wide?.nameTagScale, 0.8, 1.4, D.wide.nameTagScale) },
    clips: { captionScale: clampNum(r.clips?.captionScale, 0.7, 1.5, D.clips.captionScale) },
    trailer: {
      oneWord: r.trailer?.oneWord === undefined ? D.trailer.oneWord : Boolean(r.trailer.oneWord),
      captionScale: clampNum(r.trailer?.captionScale, 0.7, 1.5, D.trailer.captionScale),
      cardScale: clampNum(r.trailer?.cardScale, 0.7, 1.3, D.trailer.cardScale),
    },
  };
}

/**
 * A valid design from anything (Gemini's answer, a saved copy, the hand panel), or null. The colours are kept
 * exactly as chosen (user, 12/13/2026: identical in 16:9, clips and trailers, no automatic replacements); the
 * Etapa 12 warns when one will not read over the picture (docDesignColorWarnings).
 */
export function normalizeDocGraphicsDesign(raw: any): DocGraphicsDesign | null {
  if (!raw || typeof raw !== 'object' || raw.original) return null;
  if (!raw.posterFont && !raw.textFont && !raw.nameFont && !raw.accent && !raw.paper) return null;
  const C = CLASSIC_DOC_GRAPHICS_DESIGN;
  const reason = String(raw.reason || '').trim().slice(0, 300);
  const textFont = pickFont(raw.textFont || raw.nameFont, 'text');
  return {
    posterFont: pickFont(raw.posterFont, 'poster'),
    textFont,
    // The text letters are also the name tags' (user, 12/13/2026)
    nameFont: textFont,
    accent: pickColor(raw.accent, C.accent),
    paper: pickColor(raw.paper, C.paper),
    tape: pickColor(raw.tape, C.tape),
    mark: pickColor(raw.mark, C.mark),
    highlight: pickColor(raw.highlight, C.highlight),
    look: normalizeDocDesignLook(raw.look),
    motion: normalizeDocGraphicsMotion(raw.motion),
    formats: normalizeDocDesignFormats(raw.formats),
    ...(raw.locked ? { locked: true } : {}),
    ...(reason ? { reason } : {}),
    ...(raw.source === 'gemini' || raw.source === 'hand' || raw.source === 'clips' ? { source: raw.source } : {}),
  };
}

/** The design a documentary uses (null: none yet — the classic 16:9 graphics and plain clips) */
export function docGraphicsDesignOf(doc: { docGraphicsDesign?: SavedDocGraphicsDesign | null } | null | undefined): DocGraphicsDesign | null {
  return normalizeDocGraphicsDesign(doc?.docGraphicsDesign);
}

/** The design as a documentary saves it. */
export function savedDocDesign(d: DocGraphicsDesign, source: 'gemini' | 'hand' | 'clips' = d.source || 'hand'): SavedDocGraphicsDesign {
  return { ...d, source, editedAt: Date.now() };
}

/**
 * What makes two designs the same combination: the letters, the colours (rounded, so near-identical tones count as
 * equal), the title's and captions' look and the graphics' animations.
 */
export function docGraphicsDesignSignature(d: DocGraphicsDesign | null): string {
  const x = d || CLASSIC_DOC_GRAPHICS_DESIGN;
  const q = (hex: string) => (parseHex(hex) || [0, 0, 0]).map((v) => Math.round(v / 32)).join('.');
  const L = x.look || DEFAULT_DOC_DESIGN_LOOK;
  const M = x.motion || CLASSIC_GRAPHICS_MOTION;
  return [
    x.posterFont,
    x.textFont,
    q(x.accent),
    q(x.paper),
    q(x.tape),
    q(x.mark),
    q(x.highlight),
    L.texture,
    L.outline,
    L.shadow,
    L.titleAnimation,
    L.titleShrink,
    L.captionAnimation,
    L.captionEdge,
    M.text,
    M.marks,
    M.stamp,
    M.fade,
    M.route,
  ].join('|');
}

/** The design, changed just enough (its animations, then the text letters) not to repeat another documentary's. */
export function makeDocGraphicsDesignUnique(
  d: DocGraphicsDesign,
  usedSignatures: string[]
): { design: DocGraphicsDesign; changed: boolean } {
  const used = new Set(usedSignatures);
  if (!used.has(docGraphicsDesignSignature(d))) return { design: d, changed: false };
  for (const ca of VIRAL_CAPTION_ANIMS) {
    for (const ta of VIRAL_TITLE_ANIMS) {
      const c = { ...d, look: { ...d.look, captionAnimation: ca.id, titleAnimation: ta.id } };
      if (!used.has(docGraphicsDesignSignature(c))) return { design: c, changed: true };
    }
  }
  for (const tf of docGraphicsFontsFor('text').map((f) => f.id)) {
    const c = { ...d, textFont: tf, nameFont: tf };
    if (!used.has(docGraphicsDesignSignature(c))) return { design: c, changed: true };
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

/**
 * What the Etapa 12 warns about (the colours are never changed on their own): a colour that will not read over
 * the picture, or two that cannot be told apart where one marks the other.
 */
export function docDesignColorWarnings(d: DocGraphicsDesign | null | undefined): string[] {
  if (!d) return [];
  const out: string[] = [];
  const L = docGraphicLuminance;
  const contrast = (a: string, b: string) => (Math.max(L(a), L(b)) + 0.05) / (Math.min(L(a), L(b)) + 0.05);
  const dist = (a: string, b: string) => {
    const x = parseHex(a) || [0, 0, 0];
    const y = parseHex(b) || [0, 0, 0];
    return Math.sqrt(x.reduce((acc, v, i) => acc + (v - y[i]) * (v - y[i]), 0));
  };
  if (L(d.paper) < 0.3) out.push('«Papel» es oscuro: el título y los subtítulos de los clips y tráileres, y las tarjetas negras, no se leerán sobre la imagen.');
  if (L(d.accent) < 0.1) out.push('«Destacado» es muy oscuro: las fechas, la última línea del título y la palabra que se dice no se leerán sobre la imagen.');
  if (contrast(d.paper, d.accent) < 1.3 && dist(d.paper, d.accent) < 80)
    out.push('«Papel» y «Destacado» casi no se distinguen: la palabra que se dice y la última línea del título no destacarán.');
  if (L(d.tape) > 0.08) out.push('«Cinta» no es oscura: el texto claro de las etiquetas de nombre se leerá mal.');
  if (contrast(d.tape, d.paper) < 3) out.push('«Cinta» y «Papel» tienen poco contraste: las etiquetas de nombre se leerán mal.');
  if (L(d.mark) < 0.04) out.push('«Tinta» es casi negra: los círculos, tachones y sellos no se verán sobre la imagen.');
  if (L(d.highlight) < 0.25) out.push('«Resaltador» es oscuro: el subrayado tapará el texto de las citas.');
  return out;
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
  return withDesignTiming(measure, d);
}

/**
 * The design's animations and name-tag size travel with the measure into the layouts (as the poster case does):
 * the page's painter, the export and the graphics' sounds all lay out through it, so they all follow them.
 */
function withDesignTiming(measure: DocGraphicMeasure, d: DocGraphicsDesign): DocGraphicMeasure {
  if (docGraphicFontForRole('poster', d).posterCase === 'capitalized') measure.posterCase = 'capitalized';
  const motion = d.motion || CLASSIC_GRAPHICS_MOTION;
  if (docGraphicsMotionChanged(motion)) measure.motion = motion;
  const scale = Number(d.formats?.wide?.nameTagScale) || 1;
  if (Math.abs(scale - 1) > 0.001) measure.nameTagScale = scale;
  return measure;
}

/** True when the animations are not the classic ones */
export function docGraphicsMotionChanged(m: DocGraphicsMotion | null | undefined): boolean {
  const C = CLASSIC_GRAPHICS_MOTION;
  return Boolean(m) && (m!.text !== C.text || m!.marks !== C.marks || m!.stamp !== C.stamp || m!.fade !== C.fade || m!.route !== C.route);
}

/** Seconds a graphic takes to appear and to leave with the design's fade (the classic 0.35 / 0.45 without one). */
export function docGraphicFadeSec(d: DocGraphicsDesign | null | undefined): { inSec: number; outSec: number } {
  const f = d?.motion?.fade || 'soft';
  if (f === 'slow') return { inSec: 0.8, outSec: 0.9 };
  if (f === 'cut') return { inSec: 0.08, outSec: 0.1 };
  return { inSec: 0.35, outSec: 0.45 };
}

/**
 * The rough measure the graphics' placement uses (same on the page and in the export): the classic formula for the
 * classic fonts, each font's own average width for the others.
 */
export function approxDocGraphicsMeasure(d: DocGraphicsDesign | null | undefined): DocGraphicMeasure {
  const classic: DocGraphicMeasure = (text, font, px) =>
    Array.from(String(text || '')).length * px * (String(font).includes('League') ? 0.42 : 0.56);
  if (!d) return classic;
  const measure: DocGraphicMeasure = (text, roleFont, px) => {
    const role = ROLE_OF_CLASSIC_FONT[roleFont as DocGraphicFontName];
    const r = resolveDocGraphicFont(roleFont, px, d);
    if (!role || r.font.id === CLASSIC_FONT_ID[role]) return classic(text, roleFont, px);
    return Array.from(String(text || '')).length * r.px * (role === 'poster' ? r.font.wUp : r.font.wMix) * 1.05;
  };
  // (the placement only needs the sizes; the poster case keeps the measure as it was)
  const scale = Number(d.formats?.wide?.nameTagScale) || 1;
  if (Math.abs(scale - 1) > 0.001) measure.nameTagScale = scale;
  return measure;
}

// --- Gemini ------------------------------------------------------------------------------------------

/**
 * The whole design asked to Gemini in ONE order (Etapa 12, 12/13/2026): letters, colours, the title's and captions'
 * look and the graphics' animations, chosen from the documentary's era, place and story. `others` are the designs
 * other documentaries already have (the whole combination must not repeat).
 */
export function buildDocDesignRequest(opts: {
  title: string;
  era?: string;
  place?: string;
  summary?: string;
  others: Array<{ title: string; design: DocGraphicsDesign }>;
}): string {
  const fonts = (role: DocGraphicsFontRole) =>
    docGraphicsFontsFor(role)
      .map((f) => `${f.id} (${f.mood})`)
      .join('; ');
  const list = (items: Array<{ id: string; mood: string }>) => items.map((i) => `${i.id} (${i.mood})`).join('; ');
  const O = DOC_GRAPHICS_MOTION_OPTIONS;
  const sig = (d: DocGraphicsDesign) =>
    `posterFont=${d.posterFont}, textFont=${d.textFont}, accent=${d.accent}, paper=${d.paper}, tape=${d.tape}, mark=${d.mark}, highlight=${d.highlight}, texture=${d.look.texture}, outline=${d.look.outline}, shadow=${d.look.shadow}, titleAnimation=${d.look.titleAnimation}, titleShrink=${d.look.titleShrink}, captionAnimation=${d.look.captionAnimation}, captionEdge=${d.look.captionEdge}, textMotion=${d.motion.text}`;
  return [
    `You are the art director of a history documentary channel. Choose the ONE visual design of the documentary "${opts.title}"${opts.era ? ` (${opts.era})` : ''}${opts.place ? `, ${opts.place}` : ''}: it dresses its 16:9 on-screen graphics (dates, places, name tags, quotes, maps, stamps, red-pen circles), the title and the word-by-word captions of its vertical Viral Clips, and its trailers (black title cards, timeline years, final title). Everything is identical in the three formats.`,
    opts.summary ? `What the documentary tells (Spanish narration, start): «${opts.summary}»` : '',
    `Choose every value from THIS documentary's era, place, story and mood, so the design belongs to it and to no other (e.g. stone-carved letters with jade and obsidian tones for the Aztec world, sea-chart letters with brass and navy tones for Spanish fleets, art-deco letters with brass and midnight blue for 1930s New York). Use ONLY these ids.`,
    `"posterFont" (dates, big words, stamps, the clips' and trailers' title, the black cards, the years): ${fonts('poster')}.`,
    `"textFont" (place names, quotes, name tags, and the captions of the clips and trailers; it must read easily in a sentence and in short captions): ${fonts('text')}.`,
    `Colours are free "#RRGGBB" values from the documentary's own world (materials, landscape, flags, art). They are used exactly as given everywhere, so choose them readable from the start: "paper" (the title and the captions, shown over moving video with a dark edge, and the quote cards: LIGHT, near white or a pale tint, never dark or greyish), "accent" (dates, the title's last line, the word being said, map routes, the years: bright or strongly saturated, readable over video, and clearly different from paper at a glance), "tape" (the name tags and the thesis panel: VERY dark), "mark" (the red-pen circles, strike lines and stamps: strong), "highlight" (the highlighter over quotes: light).`,
    `Title and captions of the clips and trailers: "texture" of the title letters, one of: ${list(VIRAL_TEXTURES)}; "textureAmount" from 0 to 100, keep it subtle (10–30). "outline" around the title letters, one of: ${list(VIRAL_OUTLINES)}. "shadow" behind them, one of: ${list(VIRAL_SHADOWS)} (never "none" for both). "titleAnimation", how the title comes in, one of: ${list(VIRAL_TITLE_ANIMS)}. "titleShrink", how the big title becomes the small line that stays, one of: ${list(VIRAL_TITLE_SHRINKS)}. "captionAnimation", one of: ${list(VIRAL_CAPTION_ANIMS)}. "captionEdge", the captions' dark edge and shadow, one of: ${list(VIRAL_CAPTION_EDGES)}.`,
    `Animations of the 16:9 graphics: "textMotion" (names, dates, the thesis answer), one of: ${list(O.text)}. "marksMotion" (pen strokes), one of: ${list(O.marks)}. "stampMotion", one of: ${list(O.stamp)}. "fadeMotion" (how every graphic appears and leaves), one of: ${list(O.fade)}. "routeMotion" (the journey on the map), one of: ${list(O.route)}.`,
    `"reason": one sentence in Neutral Spanish saying why this design fits this documentary.`,
    opts.others.length
      ? `The complete combination must NOT repeat any of these, already used by other documentaries (single values may repeat, the whole combination may not): ${opts.others
          .slice(0, 30)
          .map((o) => `[${o.title}: ${sig(o.design)}]`)
          .join(' ')}.`
      : '',
    `Answer ONLY with this JSON object and nothing else: {"design":{"posterFont":"...","textFont":"...","accent":"#RRGGBB","paper":"#RRGGBB","tape":"#RRGGBB","mark":"#RRGGBB","highlight":"#RRGGBB","texture":"...","textureAmount":20,"outline":"...","shadow":"...","titleAnimation":"...","titleShrink":"...","captionAnimation":"...","captionEdge":"...","textMotion":"...","marksMotion":"...","stampMotion":"...","fadeMotion":"...","routeMotion":"...","reason":"..."}}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Gemini's whole answer to a design order as a raw design (normalised later), or null: the JSON object of the
 * Etapa 12 order, or (older orders) the first "DESIGN | …" line.
 */
export function parseDocGraphicsDesignAnswer(text: string): any | null {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(raw.slice(start, end + 1).replace(/[“”]/g, '"'));
      const d = obj && typeof obj === 'object' ? (obj.design && typeof obj.design === 'object' ? obj.design : obj) : null;
      if (d && (d.posterFont || d.textFont) && (d.accent || d.paper)) {
        return {
          posterFont: d.posterFont,
          textFont: d.textFont,
          accent: d.accent,
          paper: d.paper,
          tape: d.tape,
          mark: d.mark,
          highlight: d.highlight,
          look: {
            texture: d.texture,
            textureAmount: d.textureAmount,
            outline: d.outline,
            shadow: d.shadow,
            titleAnimation: d.titleAnimation,
            titleShrink: d.titleShrink,
            captionAnimation: d.captionAnimation,
            captionEdge: d.captionEdge,
          },
          motion: { text: d.textMotion, marks: d.marksMotion, stamp: d.stampMotion, fade: d.fadeMotion, route: d.routeMotion },
          reason: d.reason || '',
          source: 'gemini',
        };
      }
    } catch {}
  }
  const line = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s>*#`_-]+/, '').trim())
    .find((l) => /^DESIGN\s*\|/i.test(l));
  if (!line) return null;
  const parts = line.split('|').map((p) => p.replace(/[*`]/g, '').replace(/^["«“]+|["»”]+$/g, '').trim());
  return parseDocGraphicsDesignLine(parts);
}

/** The DESIGN line of an older Stage 8 block as a raw design (normalised later), or null. */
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
