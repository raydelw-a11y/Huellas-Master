// Viral Clips — the design of a documentary's clips (title and captions): fonts, colours, texture, outline,
// shadow and animations. Each documentary has its own, chosen by Gemini from the documentary's era, place and
// story when the clips are asked for, and every piece can be changed by hand. Shared by the page's preview and
// the Mac's render so both draw the same thing. A documentary without a design keeps the classic look.

import { VIRAL_TITLE_LOOK } from './viralTitle';

export type ViralTexture =
  | 'none'
  | 'worn'
  | 'grain'
  | 'scratched'
  | 'stone'
  | 'ink'
  | 'halftone'
  | 'lines'
  | 'hatch'
  | 'cracked'
  | 'dust';
export type ViralShadow =
  | 'soft'
  | 'hard'
  | 'glow'
  | 'none'
  | 'wide'
  | 'drop'
  | 'long'
  | 'neon'
  | 'glow_white'
  | 'retro'
  | 'halo';
export type ViralOutline =
  | 'none'
  | 'hairline'
  | 'thin'
  | 'medium'
  | 'thick'
  | 'heavy'
  | 'soft'
  | 'white'
  | 'accent'
  | 'double'
  | 'double_white';
export type ViralTitleAnim =
  | 'fade'
  | 'words'
  | 'typewriter'
  | 'slide'
  | 'zoom'
  | 'wipe'
  | 'blur'
  | 'rise'
  | 'fall'
  | 'slide_right'
  | 'grow'
  | 'unfold'
  | 'bounce';
/** How the big opening title becomes the small line that stays on screen */
export type ViralTitleShrink =
  | 'glide'
  | 'together'
  | 'arc'
  | 'bounce'
  | 'snap'
  | 'slow'
  | 'fade'
  | 'zoom'
  | 'wipe'
  | 'slide'
  | 'drop'
  | 'cut';
export type ViralCaptionAnim =
  | 'highlight'
  | 'pop'
  | 'box'
  | 'single'
  | 'underline'
  | 'fill'
  | 'reveal'
  | 'dim'
  | 'outline'
  | 'glow'
  | 'slant'
  | 'stretch';
/** The dark edge and shadow that make the captions readable over the picture */
export type ViralCaptionEdge =
  | 'classic'
  | 'thin'
  | 'thick'
  | 'heavy'
  | 'border'
  | 'soft'
  | 'halo'
  | 'hard_shadow'
  | 'tinted'
  | 'shadow';

export interface ViralFontDef {
  id: string;
  /** Name shown in the selectors */
  label: string;
  /** Family name libass looks for (the render) and the CSS family the page registers it under */
  ass: string;
  bold?: boolean;
  /** File in data/fonts (absent: a font the system already has) */
  file?: string;
  /** Height of a capital letter ÷ ASS font size, measured with the render's own engine */
  capAss: number;
  /** Average width of a capital ÷ its height, relative to League Gothic (1 = as narrow as League Gothic) */
  widthFactor: number;
  use: 'title' | 'caption' | 'both';
  /** How the title is written: all capitals, or capitals only at the start of words (blackletter, script) */
  titleCase: 'upper' | 'capitalized';
  /** What it suits, for Gemini (English) */
  mood: string;
}

/** League Gothic's capital height ÷ ASS font size: every size of the look is expressed against it */
export const VIRAL_REF_CAP_ASS = 0.5675;
/** Arial Black's capital height ÷ CSS em: the documentary's caption size is given in Arial Black ems */
export const VIRAL_CAPTION_REF_CAP_EM = 0.716;

const F = (
  id: string,
  label: string,
  ass: string,
  file: string | undefined,
  capAss: number,
  wPerCap: number,
  use: ViralFontDef['use'],
  mood: string,
  extra: Partial<ViralFontDef> = {}
): ViralFontDef => ({
  id,
  label,
  ass,
  ...(file ? { file } : {}),
  capAss,
  widthFactor: Number((wPerCap / 0.451).toFixed(3)),
  use,
  titleCase: 'upper',
  mood,
  ...extra,
});

export const VIRAL_FONTS: ViralFontDef[] = [
  F('league_gothic', 'League Gothic', 'League Gothic', 'LeagueGothic.ttf', 0.5675, 0.451, 'both', 'tall condensed film-poster capitals; neutral, works for any era'),
  F('bebas_neue', 'Bebas Neue', 'Bebas Neue', 'BebasNeue-Regular.ttf', 0.54, 0.532, 'both', 'clean modern condensed capitals; 20th-21st century, cities, engineering'),
  F('anton', 'Anton', 'Anton', 'Anton-Regular.ttf', 0.4975, 0.52, 'both', 'very heavy condensed headline; disasters, wars, breaking-news impact'),
  F('cinzel_decorative', 'Cinzel Decorative', 'Cinzel Decorative', 'CinzelDecorative-Bold.ttf', 0.7675, 0.663, 'title', 'Roman inscription capitals with flourishes; Rome, Greece, ancient empires', { bold: true }),
  F('marcellus_sc', 'Marcellus SC', 'Marcellus SC', 'MarcellusSC-Regular.ttf', 0.56, 0.824, 'title', 'elegant classical Roman capitals; antiquity, Renaissance, museums'),
  F('caesar_dressing', 'Caesar Dressing', 'Caesar Dressing', 'CaesarDressing-Regular.ttf', 0.61, 0.648, 'title', 'rough hand-cut Greek/Roman letters; mythology, gladiators, ancient Greece'),
  F('piedra', 'Piedra', 'Piedra', 'Piedra-Regular.ttf', 0.63, 0.643, 'title', 'letters carved in stone; prehistory, Aztec, Maya, Inca and other ancient civilizations'),
  F('uncial_antiqua', 'Uncial Antiqua', 'Uncial Antiqua', 'UncialAntiqua-Regular.ttf', 0.71, 0.787, 'title', 'uncial manuscript; early Middle Ages, monasteries, Celts, Vikings'),
  F('pirata_one', 'Pirata One', 'Pirata One', 'PirataOne-Regular.ttf', 0.625, 0.489, 'title', 'readable blackletter; medieval Europe, castles, plague, crusades', { titleCase: 'capitalized' }),
  F('metamorphous', 'Metamorphous', 'Metamorphous', 'Metamorphous-Regular.ttf', 0.6, 0.945, 'title', 'medieval legend lettering; myths, legends, alchemy'),
  F('almendra', 'Almendra', 'Almendra', 'Almendra-Bold.ttf', 0.5175, 0.831, 'title', 'Spanish calligraphic hand; Spanish Golden Age, conquest, viceroyalties, colonial America', { bold: true, titleCase: 'capitalized' }),
  F('im_fell', 'IM Fell English', 'IM FELL English SC', 'IMFeENsc28P.ttf', 0.5375, 0.942, 'title', 'worn 17th-century printing type; exploration, pirates, 1500s-1700s', { titleCase: 'capitalized' }),
  F('trade_winds', 'Trade Winds', 'Trade Winds', 'TradeWinds-Regular.ttf', 0.5475, 0.855, 'title', 'old sea-chart lettering; navigation, sea voyages, the Caribbean'),
  F('old_standard', 'Old Standard', 'Old Standard TT', 'OldStandard-Bold.ttf', 0.5825, 0.934, 'title', '19th-century scientific book type; science, medicine, inventions of the 1800s', { bold: true }),
  F('abril_fatface', 'Abril Fatface', 'Abril Fatface', 'AbrilFatface-Regular.ttf', 0.52, 0.879, 'title', 'heavy elegant 19th-century headline; press, high society, industrial-era elegance'),
  F('playfair', 'Playfair Display', 'Playfair Display', 'PlayfairDisplay-Bold.ttf', 0.5025, 0.874, 'title', 'editorial serif; political history, biographies', { bold: true }),
  F('yeseva_one', 'Yeseva One', 'Yeseva One', 'YesevaOne-Regular.ttf', 0.505, 0.9, 'title', 'serif with character; royalty, belle époque, biographies'),
  F('rye', 'Rye', 'Rye', 'Rye-Regular.ttf', 0.615, 0.882, 'title', 'Wild West poster; 19th-century America, gold rush, railroads'),
  F('sancreek', 'Sancreek', 'Sancreek', 'Sancreek-Regular.ttf', 0.57, 0.671, 'title', 'ornate tuscan woodtype; circus, fairs, 19th-century shows'),
  F('ultra', 'Ultra', 'Ultra', 'Ultra-Regular.ttf', 0.5625, 1.069, 'title', 'fat slab woodtype; old newspapers, frontier towns'),
  F('alfa_slab', 'Alfa Slab One', 'Alfa Slab One', 'AlfaSlabOne-Regular.ttf', 0.5, 0.924, 'both', 'heavy slab; industry, construction, machines'),
  F('limelight', 'Limelight', 'Limelight', 'Limelight-Regular.ttf', 0.5775, 0.902, 'title', 'art deco marquee; 1920s-30s, skyscrapers, jazz age, old Hollywood'),
  F('righteous', 'Righteous', 'Righteous', 'Righteous-Regular.ttf', 0.5675, 0.834, 'both', 'rounded deco; 1930s-70s design, pop culture'),
  F('kelly_slab', 'Kelly Slab', 'Kelly Slab', 'KellySlab-Regular.ttf', 0.62, 0.753, 'title', 'geometric constructivist slab; revolutions, avant-garde 1910s-30s'),
  F('staatliches', 'Staatliches', 'Staatliches', 'Staatliches-Regular.ttf', 0.5325, 0.581, 'both', 'Bauhaus capitals; modern architecture, design, interwar Europe'),
  F('germania_one', 'Germania One', 'Germania One', 'GermaniaOne-Regular.ttf', 0.615, 0.666, 'title', 'angular German lettering; Prussia, Germany, central Europe'),
  F('ruslan_display', 'Ruslan Display', 'Ruslan Display', 'RuslanDisplay-Regular.ttf', 0.455, 1.281, 'title', 'old Slavic lettering; tsarist Russia, eastern Europe'),
  F('russo_one', 'Russo One', 'Russo One', 'RussoOne-Regular.ttf', 0.5825, 0.912, 'both', 'technical Soviet-style sans; space race, Cold War, technology'),
  F('special_elite', 'Special Elite', 'Special Elite', 'SpecialElite-Regular.ttf', 0.71, 0.821, 'both', 'typewriter; espionage, secret files, 20th-century wars, investigations'),
  F('black_ops', 'Black Ops One', 'Black Ops One', 'BlackOpsOne-Regular.ttf', 0.455, 1.028, 'title', 'military stencil; modern armies, operations, weapons'),
  F('stardos_stencil', 'Stardos Stencil', 'Stardos Stencil', 'StardosStencil-Bold.ttf', 0.505, 0.898, 'title', 'serif stencil on crates; world wars, shipping, expeditions', { bold: true }),
  F('graduate', 'Graduate', 'Graduate', 'Graduate-Regular.ttf', 0.5725, 0.854, 'title', 'college slab; sports, universities, 20th-century USA'),
  F('bowlby_sc', 'Bowlby One SC', 'Bowlby One SC', 'BowlbyOneSC-Regular.ttf', 0.4975, 0.949, 'both', 'thick poster capitals; 1950s-70s, sports, big bold stories'),
  F('fjalla_one', 'Fjalla One', 'Fjalla One', 'FjallaOne-Regular.ttf', 0.5175, 0.546, 'both', 'condensed humanist sans; nature, polar and mountain expeditions'),
  F('archivo_black', 'Archivo Black', 'Archivo Black', 'ArchivoBlack-Regular.ttf', 0.5125, 1.041, 'both', 'heavy grotesque; contemporary topics, science, economy'),
  F('permanent_marker', 'Permanent Marker', 'Permanent Marker', 'PermanentMarker-Regular.ttf', 0.53, 0.834, 'title', 'marker pen; crime, unsolved cases, street stories'),
  F('arial_black', 'Arial Black', 'Arial Black', undefined, 0.51, 1.003, 'caption', 'the classic heavy caption letter', { bold: true }),
  F('poppins_black', 'Poppins Black', 'Poppins Black', 'Poppins-Black.ttf', 0.4025, 0.887, 'caption', 'geometric, modern and friendly'),
  F('barlow_condensed', 'Barlow Condensed', 'Barlow Condensed ExtraBold', 'BarlowCondensed-ExtraBold.ttf', 0.52, 0.627, 'caption', 'condensed, technical, road-sign feel'),
  F('passion_one', 'Passion One', 'Passion One Black', 'PassionOne-Black.ttf', 0.5675, 0.88, 'caption', 'compact and punchy'),
  F('lilita_one', 'Lilita One', 'Lilita One', 'LilitaOne-Regular.ttf', 0.615, 0.796, 'caption', 'soft rounded, warm'),
  F('titan_one', 'Titan One', 'Titan One', 'TitanOne-Regular.ttf', 0.6225, 0.893, 'caption', 'very round and bold, playful'),
  F('paytone_one', 'Paytone One', 'Paytone One', 'PaytoneOne-Regular.ttf', 0.4225, 0.883, 'caption', 'rounded sans, clear'),
  F('changa_one', 'Changa One', 'Changa One', 'ChangaOne-Regular.ttf', 0.5925, 0.888, 'caption', 'squared, strong'),
  F('zilla_slab', 'Zilla Slab', 'Zilla Slab', 'ZillaSlab-Bold.ttf', 0.5425, 0.929, 'caption', 'readable slab serif, bookish', { bold: true }),
  // The 16:9 graphics' classic text letter, now also a caption letter (Etapa 12: the text letters are the captions';
  // capitals and width from its TTF metrics, the way the others were measured). A system font, like Arial Black:
  // the page asks for it by name (a file registered as "Georgia" would replace it everywhere on the page)
  F('georgia', 'Georgia', 'Georgia', undefined, 0.6098, 1.016, 'caption', 'classic bookish serif; neutral, any era', { bold: true }),
];

export const VIRAL_TITLE_FONTS = VIRAL_FONTS.filter((f) => f.use !== 'caption');
export const VIRAL_CAPTION_FONTS = VIRAL_FONTS.filter((f) => f.use !== 'title');
export const viralFontById = (id: string | undefined | null): ViralFontDef =>
  VIRAL_FONTS.find((f) => f.id === id) || VIRAL_FONTS[0];
/** Font files the Mac may serve to the page */
export const VIRAL_FONT_FILES: string[] = VIRAL_FONTS.map((f) => f.file || '').filter(Boolean);

export const VIRAL_TEXTURES: Array<{ id: ViralTexture; label: string; mood: string }> = [
  { id: 'none', label: 'Lisa (sin textura)', mood: 'clean, modern' },
  { id: 'worn', label: 'Gastada (cartel impreso)', mood: 'worn printed poster' },
  { id: 'grain', label: 'Grano de película', mood: 'film grain, old footage' },
  { id: 'scratched', label: 'Rayada (metal, celuloide)', mood: 'scratched metal or film' },
  { id: 'stone', label: 'Piedra picada', mood: 'chipped carved stone, ruins' },
  { id: 'ink', label: 'Tinta desigual (sello, imprenta)', mood: 'uneven ink, stamp, old press' },
  { id: 'halftone', label: 'Trama de puntos (periódico)', mood: 'newspaper halftone dots, pop art, comics' },
  { id: 'lines', label: 'Líneas de grabado', mood: 'engraving lines, banknotes, old TV scanlines' },
  { id: 'hatch', label: 'Rayado diagonal', mood: 'diagonal hatching, etchings, blueprints' },
  { id: 'cracked', label: 'Agrietada (pintura vieja)', mood: 'cracked old paint, dry earth, frescoes' },
  { id: 'dust', label: 'Motas de polvo', mood: 'sparse specks of dust, old photographs' },
];
export const VIRAL_SHADOWS: Array<{ id: ViralShadow; label: string; mood: string }> = [
  { id: 'soft', label: 'Sombra suave', mood: 'soft dark shadow all around; works anywhere' },
  { id: 'wide', label: 'Sombra amplia y muy suave', mood: 'wide, very soft dark shadow; calm, cinematic' },
  { id: 'halo', label: 'Halo oscuro grande', mood: 'big dark halo behind the words; busy bright pictures' },
  { id: 'hard', label: 'Sombra dura desplazada', mood: 'hard offset shadow; posters, impact' },
  { id: 'drop', label: 'Sombra caída difuminada', mood: 'blurred shadow falling down-right; modern, clean' },
  { id: 'long', label: 'Sombra larga (letras en 3D)', mood: 'long stacked shadow, letters look solid; retro signs, sport' },
  { id: 'retro', label: 'Sombra del otro color del título', mood: 'offset shadow in the title\'s other colour; 60s-80s, comics' },
  { id: 'glow', label: 'Resplandor de color', mood: 'soft glow in the letters\' colour; mystery, magic' },
  { id: 'neon', label: 'Neón (resplandor fuerte)', mood: 'strong neon glow; night, cities, technology' },
  { id: 'glow_white', label: 'Resplandor blanco', mood: 'white glow; sacred, dreamlike, snow' },
  { id: 'none', label: 'Sin sombra', mood: 'no shadow (needs an outline)' },
];
export const VIRAL_OUTLINES: Array<{ id: ViralOutline; label: string; mood: string }> = [
  { id: 'none', label: 'Sin contorno', mood: 'no edge (needs a shadow)' },
  { id: 'hairline', label: 'Contorno muy fino', mood: 'hairline dark edge' },
  { id: 'thin', label: 'Contorno fino', mood: 'thin dark edge' },
  { id: 'medium', label: 'Contorno medio', mood: 'medium dark edge' },
  { id: 'thick', label: 'Contorno grueso', mood: 'thick dark edge' },
  { id: 'heavy', label: 'Contorno muy grueso', mood: 'very thick dark edge; stickers, comics' },
  { id: 'soft', label: 'Contorno difuminado', mood: 'dark edge with a soft rim' },
  { id: 'white', label: 'Contorno blanco con filo negro', mood: 'white edge with a black rim; stickers' },
  { id: 'accent', label: 'Contorno del otro color del título', mood: 'edge in the title\'s other colour with a black rim' },
  { id: 'double', label: 'Contorno doble (negro, color, negro)', mood: 'double edge in the letters\' colour; sport, signs' },
  { id: 'double_white', label: 'Contorno doble (negro, blanco, negro)', mood: 'double edge with a white ring; retro signs' },
];
export const VIRAL_TITLE_ANIMS: Array<{ id: ViralTitleAnim; label: string; mood: string }> = [
  { id: 'fade', label: 'Aparece entero', mood: 'the whole title fades in; calm, solemn' },
  { id: 'words', label: 'Palabra a palabra', mood: 'words fade in one after another; narrative' },
  { id: 'typewriter', label: 'Máquina de escribir', mood: 'words typed in sharply one by one; files, investigation' },
  { id: 'slide', label: 'Desliza desde un lado', mood: 'words slide in from the side; movement, journeys' },
  { id: 'zoom', label: 'Zoom con golpe', mood: 'each word lands with a punch; impact, war, disaster' },
  { id: 'wipe', label: 'Revelado con barrido', mood: 'each word is revealed left to right; discovery, mystery' },
  { id: 'blur', label: 'De desenfocado a nítido', mood: 'words come into focus; memory, dream, the distant past' },
  { id: 'rise', label: 'Sube desde abajo', mood: 'words rise into place; hope, growth, construction' },
  { id: 'fall', label: 'Cae desde arriba', mood: 'words drop into place; weight, fate, verdicts' },
  { id: 'slide_right', label: 'Desliza desde la derecha', mood: 'words slide in from the right; return, pursuit' },
  { id: 'grow', label: 'Crece desde pequeño', mood: 'each word grows from small; revelation, something coming closer' },
  { id: 'unfold', label: 'Se despliega', mood: 'each word unfolds from a line; scrolls, maps, banners' },
  { id: 'bounce', label: 'Rebote', mood: 'each word bounces in; lively, curious, playful stories' },
];
export const VIRAL_TITLE_SHRINKS: Array<{ id: ViralTitleShrink; label: string; mood: string }> = [
  { id: 'glide', label: 'Desliza palabra a palabra', mood: 'each word glides and shrinks to its place, one after another' },
  { id: 'together', label: 'Todo el título a la vez', mood: 'the whole title glides and shrinks at once; sober' },
  { id: 'arc', label: 'Viaja en arco', mood: 'words travel on a curve; elegant, flowing' },
  { id: 'bounce', label: 'Llega con rebote', mood: 'words overshoot and settle; lively' },
  { id: 'snap', label: 'Golpe rápido', mood: 'words snap to their place very fast; impact, action' },
  { id: 'slow', label: 'Lento y suave', mood: 'a slow, calm glide; solemn, contemplative' },
  { id: 'fade', label: 'Fundido', mood: 'the big title fades out while the small one fades in; calm' },
  { id: 'zoom', label: 'Zoom', mood: 'the big title shrinks away and the small one lands; punchy' },
  { id: 'wipe', label: 'Barrido', mood: 'the big title is wiped away and the small one is revealed; discovery' },
  { id: 'slide', label: 'Deslizamiento lateral', mood: 'the big title leaves to one side and the small one comes from the other; journeys' },
  { id: 'drop', label: 'Caída', mood: 'the big title falls away and the small one drops in; weight, endings' },
  { id: 'cut', label: 'Corte palabra a palabra', mood: 'words vanish and reappear small one by one, sharply; files, investigation' },
];
export const VIRAL_CAPTION_ANIMS: Array<{ id: ViralCaptionAnim; label: string; mood: string }> = [
  { id: 'highlight', label: 'Resalta la palabra', mood: 'the spoken word changes colour' },
  { id: 'pop', label: 'La palabra salta', mood: 'the spoken word pops bigger' },
  { id: 'box', label: 'Caja de color', mood: 'the spoken word sits on a colour block' },
  { id: 'single', label: 'Una palabra cada vez', mood: 'only the spoken word on screen, large' },
  { id: 'underline', label: 'Subrayado que avanza', mood: 'an underline follows the spoken word' },
  // ('fill', «Se va pintando (karaoke)», retired 12/10/2026: the user wants a word said to go back to its colour;
  // a design that had it now shows 'highlight', see normalizeViralStyle)
  { id: 'reveal', label: 'Aparecen al decirse', mood: 'each word appears when it is spoken' },
  { id: 'dim', label: 'Las demás se apagan', mood: 'the spoken word is bright, the others are dimmed' },
  { id: 'outline', label: 'Borde de color', mood: 'the spoken word gets a thick edge in the active colour' },
  { id: 'glow', label: 'Brillo en la palabra', mood: 'the spoken word glows in the active colour' },
  { id: 'slant', label: 'La palabra se inclina', mood: 'the spoken word leans forward in the active colour' },
  { id: 'stretch', label: 'La palabra se estira', mood: 'the spoken word grows taller in the active colour' },
];
export const VIRAL_CAPTION_EDGES: Array<{ id: ViralCaptionEdge; label: string; mood: string }> = [
  { id: 'classic', label: 'Borde negro y sombra (clásico)', mood: 'black edge and a small shadow; works anywhere' },
  { id: 'thin', label: 'Borde fino', mood: 'thin black edge; elegant, light' },
  { id: 'thick', label: 'Borde grueso', mood: 'thick black edge; strong' },
  { id: 'heavy', label: 'Borde muy grueso', mood: 'very thick black edge; stickers, comics' },
  { id: 'border', label: 'Solo borde, sin sombra', mood: 'black edge, no shadow; flat, clean' },
  { id: 'soft', label: 'Borde difuminado', mood: 'soft dark rim; cinematic' },
  { id: 'halo', label: 'Halo oscuro', mood: 'big soft dark halo; busy bright pictures' },
  { id: 'hard_shadow', label: 'Sombra dura grande', mood: 'thin edge and a big hard shadow; posters, retro' },
  { id: 'tinted', label: 'Borde del color del texto, oscurecido', mood: 'edge in a dark tone of the caption colour; warm, painted' },
  { id: 'shadow', label: 'Casi sin borde, con sombra', mood: 'hairline edge and a shadow; modern, light' },
];
/** Sizes offered for the captions (1 = the documentary's own 9:16 caption size) */
export const VIRAL_CAPTION_SIZES: Array<{ value: number; label: string }> = [
  { value: 0.7, label: 'Mínima (70%)' },
  { value: 0.8, label: 'Muy pequeña (80%)' },
  { value: 0.85, label: 'Pequeña (85%)' },
  { value: 0.92, label: 'Algo pequeña (92%)' },
  { value: 1.0, label: 'Normal (100%)' },
  { value: 1.08, label: 'Algo grande (108%)' },
  { value: 1.15, label: 'Grande (115%)' },
  { value: 1.22, label: 'Muy grande (122%)' },
  { value: 1.3, label: 'XL Viral (130%)' },
  { value: 1.4, label: 'XXL (140%)' },
  { value: 1.5, label: 'Máxima (150%)' },
];
/** Ready-made colour sets: title, the title's last line, captions and the spoken word */
export const VIRAL_PALETTES: Array<{
  id: string;
  label: string;
  titleColor: string;
  titleAccentColor: string;
  captionColor: string;
  captionActiveColor: string;
}> = [
  { id: 'bone_gold', label: 'Hueso y oro (clásica)', titleColor: '#EFE7D6', titleAccentColor: '#E3AA3C', captionColor: '#FFE600', captionActiveColor: '#FFFFFF' },
  { id: 'white', label: 'Blanco puro', titleColor: '#FFFFFF', titleAccentColor: '#FFFFFF', captionColor: '#FFFFFF', captionActiveColor: '#FFE600' },
  { id: 'parchment_blood', label: 'Pergamino y sangre (medieval)', titleColor: '#F1E2C0', titleAccentColor: '#D8362B', captionColor: '#F1E2C0', captionActiveColor: '#FF5A4D' },
  { id: 'marble_laurel', label: 'Mármol y laurel (Roma, Grecia)', titleColor: '#F4F1EA', titleAccentColor: '#C9A227', captionColor: '#F4F1EA', captionActiveColor: '#E8C547' },
  { id: 'jade_obsidian', label: 'Jade y turquesa (Mesoamérica)', titleColor: '#E9F5EC', titleAccentColor: '#2FBF8F', captionColor: '#7FE3C4', captionActiveColor: '#FFFFFF' },
  { id: 'desert_sun', label: 'Arena y sol (Egipto, desierto)', titleColor: '#F6DFA6', titleAccentColor: '#F08A24', captionColor: '#FFD27A', captionActiveColor: '#FFFFFF' },
  { id: 'sea_brass', label: 'Mar y latón (navegación)', titleColor: '#E6F2F7', titleAccentColor: '#D9A441', captionColor: '#9FD8F0', captionActiveColor: '#FFE9A8' },
  { id: 'steel_ember', label: 'Acero y brasa (guerra, industria)', titleColor: '#DDE3EA', titleAccentColor: '#FF6A2B', captionColor: '#FFFFFF', captionActiveColor: '#FF8A4C' },
  { id: 'deco_night', label: 'Latón y azul noche (años 20-30)', titleColor: '#F3E3B3', titleAccentColor: '#6FA8FF', captionColor: '#F3E3B3', captionActiveColor: '#9CC3FF' },
  { id: 'soviet', label: 'Rojo y crema (revoluciones)', titleColor: '#F5EBD7', titleAccentColor: '#FF3B30', captionColor: '#FFFFFF', captionActiveColor: '#FF5147' },
  { id: 'lab_green', label: 'Blanco y verde (ciencia, medicina)', titleColor: '#F2FBF4', titleAccentColor: '#4ADE80', captionColor: '#FFFFFF', captionActiveColor: '#4ADE80' },
  { id: 'neon_city', label: 'Neón (ciudad, tecnología)', titleColor: '#F5F0FF', titleAccentColor: '#FF4FD8', captionColor: '#5EEBFF', captionActiveColor: '#FF7AE5' },
  { id: 'ice', label: 'Hielo (polos, montaña)', titleColor: '#F4FBFF', titleAccentColor: '#7FD4FF', captionColor: '#DFF4FF', captionActiveColor: '#7FD4FF' },
  { id: 'sepia', label: 'Sepia (fotografía antigua)', titleColor: '#F0DFC4', titleAccentColor: '#C98F5A', captionColor: '#F0DFC4', captionActiveColor: '#FFFFFF' },
];

export interface ViralDocStyle {
  titleFont: string;
  captionFont: string;
  /** Most of the title, and its last line (hex #RRGGBB) */
  titleColor: string;
  titleAccentColor: string;
  /** Captions, and the word being said */
  captionColor: string;
  captionActiveColor: string;
  texture: ViralTexture;
  /** 0–100 */
  textureAmount: number;
  outline: ViralOutline;
  shadow: ViralShadow;
  titleAnimation: ViralTitleAnim;
  captionAnimation: ViralCaptionAnim;
  /** How the big title becomes the small line (absent in older designs: 'glide') */
  titleShrink: ViralTitleShrink;
  /** The captions' edge and shadow (absent in older designs: 'classic') */
  captionEdge: ViralCaptionEdge;
  /** Who chose it and why (Gemini's own words) */
  source?: 'gemini' | 'manual';
  reason?: string;
}

/**
 * What a documentary's clips look like while it has no design of its own: plain white letters, no texture, no
 * colour accents. Every other look (the first one, of Video 30, included) is a design chosen for a documentary.
 */
export const VIRAL_PLAIN_STYLE: ViralDocStyle = {
  titleFont: 'bebas_neue',
  captionFont: 'arial_black',
  titleColor: '#FFFFFF',
  titleAccentColor: '#FFFFFF',
  captionColor: '#FFFFFF',
  captionActiveColor: '#FFFFFF',
  texture: 'none',
  textureAmount: 0,
  outline: 'thin',
  shadow: 'soft',
  titleAnimation: 'fade',
  captionAnimation: 'pop',
  titleShrink: 'glide',
  captionEdge: 'classic',
};

/** The first design (Video 30's): poster letters in bone white and gold, yellow captions */
export const VIRAL_CLASSIC_STYLE: ViralDocStyle = {
  titleFont: 'league_gothic',
  captionFont: 'arial_black',
  titleColor: '#EFE7D6',
  titleAccentColor: '#E3AA3C',
  captionColor: '#FFE600',
  captionActiveColor: '#FFFFFF',
  texture: 'worn',
  textureAmount: 80,
  outline: 'none',
  shadow: 'soft',
  titleAnimation: 'fade',
  captionAnimation: 'highlight',
  titleShrink: 'glide',
  captionEdge: 'classic',
};

/**
 * How hard a texture bites for an amount of 0–100: nothing at 0, barely there at 5, moderate at 100.
 * (80 is the wear the first design, Video 30's, has always had.)
 */
export function viralTextureStrength(amount: number): number {
  return Math.max(0, Math.min(1, (Number(amount) || 0) / 100)) * 0.625;
}

// --- Colours ---------------------------------------------------------------------------------------------

export function parseViralHex(raw: unknown): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(String(raw || '').trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
const toHex = (rgb: [number, number, number]) =>
  `#${rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
/** Relative luminance, 0 (black) – 1 (white) */
export function viralLuminance(hex: string): number {
  const rgb = parseViralHex(hex) || [255, 255, 255];
  const lin = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}
/** The colour, lightened just enough to read over video with a dark edge around it */
function readableOverVideo(hex: string, minLum: number): string {
  let rgb = parseViralHex(hex);
  if (!rgb) return '#FFFFFF';
  for (let i = 0; i < 12 && viralLuminance(toHex(rgb)) < minLum; i++) {
    rgb = rgb.map((v) => v + (255 - v) * 0.18) as [number, number, number];
  }
  return toHex(rgb);
}
const contrast = (a: string, b: string) => {
  const la = viralLuminance(a);
  const lb = viralLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};
/** Two colours a viewer tells apart at a glance: by brightness or by hue (yellow and white count). */
const colorsDiffer = (a: string, b: string): boolean => {
  const ra = parseViralHex(a) || [0, 0, 0];
  const rb = parseViralHex(b) || [0, 0, 0];
  const dist = Math.sqrt(ra.reduce((acc, v, i) => acc + (v - rb[i]) * (v - rb[i]), 0));
  return contrast(a, b) >= 1.3 || dist >= 80;
};
/** ASS colour (&HBBGGRR&) of a hex colour */
export function viralHexToAss(hex: string): string {
  const [r, g, b] = parseViralHex(hex) || [255, 255, 255];
  const h = (v: number) => v.toString(16).padStart(2, '0').toUpperCase();
  return `&H00${h(b)}${h(g)}${h(r)}&`;
}
/** Dark or light ink that reads on top of the colour (for the caption "box") */
export const viralInkOn = (hex: string): string => (viralLuminance(hex) > 0.4 ? '#101010' : '#FFFFFF');

// --- Reading a design (Gemini's answer, a saved one, or the selectors) ---------------------------------------

const pick = <T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T => {
  const v = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_') as T;
  return allowed.includes(v) ? v : fallback;
};

/** A complete, valid design from whatever was given (null when nothing usable was given). */
export function normalizeViralStyle(raw: any): ViralDocStyle | null {
  if (!raw || typeof raw !== 'object') return null;
  const C = VIRAL_CLASSIC_STYLE;
  const fontId = (v: unknown, list: ViralFontDef[], fallback: string) => {
    const want = String(v || '')
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_');
    const hit = list.find((f) => f.id === want || f.label.toLowerCase().replace(/[\s-]+/g, '_') === want);
    return hit ? hit.id : fallback;
  };
  const amountRaw = Number(raw.textureAmount);
  const style: ViralDocStyle = {
    titleFont: fontId(raw.titleFont, VIRAL_TITLE_FONTS, C.titleFont),
    // (any letter: the documentary's text letters dress the captions since the Etapa 12)
    captionFont: fontId(raw.captionFont, VIRAL_FONTS, C.captionFont),
    // Strong reds and blues are kept (they read with the dark edge); only really dark tones are lightened
    titleColor: readableOverVideo(parseViralHex(raw.titleColor) ? raw.titleColor : C.titleColor, 0.12),
    titleAccentColor: readableOverVideo(parseViralHex(raw.titleAccentColor) ? raw.titleAccentColor : C.titleAccentColor, 0.12),
    captionColor: readableOverVideo(parseViralHex(raw.captionColor) ? raw.captionColor : C.captionColor, 0.12),
    captionActiveColor: readableOverVideo(parseViralHex(raw.captionActiveColor) ? raw.captionActiveColor : C.captionActiveColor, 0.12),
    texture: pick(raw.texture, VIRAL_TEXTURES.map((t) => t.id), C.texture),
    textureAmount: Number.isFinite(amountRaw) ? Math.max(0, Math.min(100, Math.round(amountRaw <= 1 && amountRaw > 0 ? amountRaw * 100 : amountRaw))) : C.textureAmount,
    outline: pick(raw.outline, VIRAL_OUTLINES.map((o) => o.id), C.outline),
    shadow: pick(raw.shadow, VIRAL_SHADOWS.map((s) => s.id), C.shadow),
    titleAnimation: pick(raw.titleAnimation, VIRAL_TITLE_ANIMS.map((a) => a.id), C.titleAnimation),
    captionAnimation: pick(raw.captionAnimation === 'fill' ? 'highlight' : raw.captionAnimation, VIRAL_CAPTION_ANIMS.map((a) => a.id), C.captionAnimation),
    titleShrink: pick(raw.titleShrink, VIRAL_TITLE_SHRINKS.map((a) => a.id), C.titleShrink),
    captionEdge: pick(raw.captionEdge, VIRAL_CAPTION_EDGES.map((a) => a.id), C.captionEdge),
    source: raw.source === 'gemini' ? 'gemini' : 'manual',
    reason: String(raw.reason || '').replace(/\s+/g, ' ').trim().slice(0, 400),
  };
  // Letters with no edge at all cannot be read over a bright picture
  if (style.shadow === 'none' && style.outline === 'none') style.outline = 'thin';
  // The spoken word must stand out from the rest of the caption
  // (only where the colour is what marks it: with the other animations both may be the same)
  const colourMarksWord = (['highlight', 'box', 'fill', 'outline', 'glow', 'dim'] as ViralCaptionAnim[]).includes(style.captionAnimation);
  if (colourMarksWord && !colorsDiffer(style.captionColor, style.captionActiveColor)) {
    style.captionActiveColor = colorsDiffer(style.captionColor, '#FFFFFF') ? '#FFFFFF' : style.titleAccentColor;
    if (!colorsDiffer(style.captionColor, style.captionActiveColor)) style.captionActiveColor = '#FFE600';
  }
  return style;
}

/** What makes two designs the same combination (colours rounded, so near-identical tones count as equal). */
export function viralStyleSignature(style: ViralDocStyle): string {
  const q = (hex: string) => (parseViralHex(hex) || [0, 0, 0]).map((v) => Math.round(v / 32)).join('.');
  return [
    style.titleFont,
    style.captionFont,
    q(style.titleColor),
    q(style.titleAccentColor),
    q(style.captionColor),
    q(style.captionActiveColor),
    style.texture,
    style.outline,
    style.shadow,
    style.titleAnimation,
    style.captionAnimation,
    style.titleShrink,
    style.captionEdge,
  ].join('|');
}

/** The design, changed just enough (its animations) not to repeat a combination another documentary has. */
export function makeViralStyleUnique(style: ViralDocStyle, usedSignatures: string[]): { style: ViralDocStyle; changed: boolean } {
  const used = new Set(usedSignatures);
  if (!used.has(viralStyleSignature(style))) return { style, changed: false };
  for (const ca of VIRAL_CAPTION_ANIMS) {
    for (const ta of VIRAL_TITLE_ANIMS) {
      const candidate = { ...style, titleAnimation: ta.id, captionAnimation: ca.id };
      if (!used.has(viralStyleSignature(candidate))) return { style: candidate, changed: true };
    }
  }
  return { style, changed: false };
}

/** One-line summary of a design, for Gemini's list of combinations already taken. */
export function describeViralStyle(style: ViralDocStyle): string {
  return `titleFont=${style.titleFont}, captionFont=${style.captionFont}, titleColor=${style.titleColor}, titleAccentColor=${style.titleAccentColor}, captionColor=${style.captionColor}, captionActiveColor=${style.captionActiveColor}, texture=${style.texture}, outline=${style.outline}, shadow=${style.shadow}, titleAnimation=${style.titleAnimation}, titleShrink=${style.titleShrink}, captionAnimation=${style.captionAnimation}, captionEdge=${style.captionEdge}`;
}

/**
 * The part of Gemini's order that asks for the documentary's design (English, like the rest of the order).
 * `usedByOthers` are the combinations other documentaries already have.
 */
export function buildViralStyleRequest(usedByOthers: Array<{ title: string; style: ViralDocStyle }>): string {
  const list = (items: Array<{ id: string; mood: string }>) => items.map((i) => `${i.id} (${i.mood})`).join('; ');
  const used = usedByOthers.length
    ? ` The complete combination must NOT repeat any of these, already used by other documentaries (single values may repeat, the whole combination may not): ${usedByOthers
        .slice(0, 30)
        .map((u) => `[${u.title}: ${describeViralStyle(u.style)}]`)
        .join(' ')}.`
    : '';
  return (
    ` ON-SCREEN DESIGN: also return a top-level "style" object with the design shared by ALL the clips of this documentary (the big on-screen title and the captions). Choose every value from THIS documentary's era, place, story and mood, so the design belongs to this documentary and to no other (for example: letters carved in stone with jade and obsidian tones for the Aztec world, blackletter with parchment and blood-red tones for medieval Europe, art-deco letters with brass and midnight-blue tones for 1930s New York).` +
    ` Use ONLY these ids. "titleFont", one of: ${list(VIRAL_TITLE_FONTS)}.` +
    ` "captionFont", one of: ${list(VIRAL_CAPTION_FONTS)}.` +
    ` "texture" of the title letters, one of: ${list(VIRAL_TEXTURES)}; "textureAmount" from 0 to 100: keep it subtle, normally between 10 and 30 (100 is only moderate wear), so the letters stay clean and easy to read (the texture is a faint hint, never damage).` +
    ` "outline", the edge around the title letters, one of: ${list(VIRAL_OUTLINES)}. "shadow", what lies behind the title letters, one of: ${list(VIRAL_SHADOWS)} (never "none" for both).` +
    ` "titleAnimation", how the title comes in, one of: ${list(VIRAL_TITLE_ANIMS)}.` +
    ` "titleShrink", how the big title becomes the small line that stays on screen, one of: ${list(VIRAL_TITLE_SHRINKS)}.` +
    ` "captionAnimation", one of: ${list(VIRAL_CAPTION_ANIMS)}.` +
    ` "captionEdge", the dark edge and shadow of the captions, one of: ${list(VIRAL_CAPTION_EDGES)}.` +
    ` Colours are free "#RRGGBB" values taken from the documentary's own world (its materials, landscape, flags, art): "titleColor" (most of the title), "titleAccentColor" (the title's last line; it must clearly differ from titleColor), "captionColor" (the captions: ALWAYS exactly the same value as titleColor) and "captionActiveColor" (the word being spoken: ALWAYS exactly the same value as titleAccentColor). The caption colours must match the title's palette. All four are shown over moving video with a dark edge, so they must be light or strongly saturated, never dark or greyish.` +
    ` "reason": one sentence in Neutral Spanish saying why this design fits this documentary.` +
    used +
    ` Shape: "style":{"titleFont":"...","captionFont":"...","titleColor":"#RRGGBB","titleAccentColor":"#RRGGBB","captionColor":"#RRGGBB","captionActiveColor":"#RRGGBB","texture":"...","textureAmount":50,"outline":"...","shadow":"...","titleAnimation":"...","titleShrink":"...","captionAnimation":"...","captionEdge":"...","reason":"..."}.`
  );
}

// --- Title text in a font ----------------------------------------------------------------------------------

const SMALL_WORDS = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'o', 'u', 'a', 'al', 'en', 'que', 'un', 'una', 'por', 'con', 'se', 'su', 'sus', 'lo', 'para', 'sin']);
/** The title's text as the font wants it: all capitals, or capitals at the start of the main words. */
export function applyViralTitleCase(text: string, mode: ViralFontDef['titleCase'], isFirstWord = false): string {
  const t = String(text || '');
  if (mode !== 'capitalized') return t.toUpperCase();
  const lower = t.toLowerCase();
  const bare = lower.replace(/[^a-záéíóúñü]/g, '');
  if (bare === 'youtube') return lower.replace('youtube', 'YouTube');
  if (!isFirstWord && SMALL_WORDS.has(bare)) return lower;
  return lower.replace(/[a-záéíóúñü]/, (c) => c.toUpperCase());
}
/** A whole line ("white part|accent part" keeps its mark), word by word. `startsTitle`: it is the first line. */
export function applyViralTitleCaseToLine(line: string, mode: ViralFontDef['titleCase'], startsTitle: boolean): string {
  if (mode !== 'capitalized') return String(line || '').toUpperCase();
  let first = startsTitle;
  let afterColon = false;
  return String(line || '')
    .split(/(\s+|\|)/)
    .map((tok) => {
      if (!tok || /^\s+$/.test(tok) || tok === '|') return tok;
      const out = applyViralTitleCase(tok, mode, first || afterColon);
      first = false;
      afterColon = /[:.?!]$/.test(tok);
      return out;
    })
    .join('');
}

/** One word of the title as it is drawn: its text in the font's case, and whether it takes the accent colour. */
export interface ViralTitleWordDraw {
  text: string;
  accent: boolean;
}
/**
 * The title's lines word by word, as the render draws them: "main part|accent part" on one line, otherwise a
 * line is in the main colour, or in the accent colour when it is the last one; each word in the font's case.
 */
export function viralTitleWordLines(rawLines: string[], mode: ViralFontDef['titleCase']): ViralTitleWordDraw[][] {
  const lines = rawLines.map((l) => String(l || '').trim()).filter(Boolean);
  let isFirstWord = true;
  let afterStop = false;
  const cased = (text: string) => {
    const out = mode === 'capitalized' ? applyViralTitleCase(text, mode, isFirstWord || afterStop) : text;
    isFirstWord = false;
    afterStop = /[:.?!]$/.test(text);
    return out;
  };
  return lines
    .map((line, i) => {
      const toWords = (part: string, accent: boolean) =>
        part
          .split(/\s+/)
          .filter(Boolean)
          .map((text) => ({ text: cased(text), accent }));
      if (line.includes('|')) {
        const [mainPart, accentPart] = line.split('|');
        return [...toWords(mainPart, false), ...toWords(accentPart || '', true)];
      }
      return toWords(line, i === lines.length - 1);
    })
    .filter((l) => l.length > 0);
}

/** Sizes of the title look for a font: an ASS font size `fontSize` drawn in it, as League Gothic units. */
export function viralTitleUnit(font: ViralFontDef, fontSize: number): number {
  return (fontSize * font.capAss) / VIRAL_REF_CAP_ASS;
}
/** Largest ASS font size of the font whose capitals are as tall as League Gothic's at `refFontSize`. */
export function viralMaxFontSizeFor(font: ViralFontDef, refFontSize: number): number {
  return (refFontSize * VIRAL_REF_CAP_ASS) / font.capAss;
}
/**
 * Distance between the title's lines next to the classic one (1): fonts written with real lower-case letters
 * need room for the strokes that go above and below the line.
 */
export function viralTitleLineStepFactor(font: ViralFontDef): number {
  return font.titleCase === 'capitalized' && font.id !== 'im_fell' ? 1.16 : 1;
}

/** What the title's height estimate needs to know about a font (see estimateViralBigTitleHeightFrac). */
export function viralTitleFontMetrics(font: ViralFontDef): { widthFactor: number; capAss: number; lineStepFactor: number } {
  return { widthFactor: font.widthFactor, capAss: font.capAss, lineStepFactor: viralTitleLineStepFactor(font) };
}

// --- Captions ------------------------------------------------------------------------------------------------

/**
 * Size of the captions' capitals next to the classic ones (1): narrow fonts are drawn a little taller so they
 * weigh the same on screen, and "one word at a time" is larger.
 */
export function viralCaptionSizeFactor(font: ViralFontDef, anim: ViralCaptionAnim): number {
  return (font.widthFactor < 1.45 ? 1.15 : 1) * (anim === 'single' ? 1.3 : 1);
}
/** "box": padding of the colour block around the spoken word, in capital heights */
export const VIRAL_CAPTION_BOX_PAD_CAPS = 0.37;

// --- What lies under the title's letters (shadow and outline) ------------------------------------------------

/** Whose colour a piece under the letters takes: black, white, the word's own colour or the title's other one */
export type ViralUnderInk = 'black' | 'white' | 'word' | 'other' | 'other_deep';
/**
 * One piece drawn under a word: the word again with an edge `bord` thick around it, blurred by `blur`
 * (both in title units: League Gothic font sizes), `opacity` strong and moved by (dx, dy).
 * The render (libass) and the page's preview (CSS) both draw exactly this list, in order.
 */
export interface ViralUnderPass {
  ink: ViralUnderInk;
  bord: number;
  blur: number;
  opacity: number;
  dx: number;
  dy: number;
}
const up = (ink: ViralUnderInk, bord: number, blur = 0, opacity = 1, dx = 0, dy = 0): ViralUnderPass => ({
  ink,
  bord,
  blur,
  opacity,
  dx,
  dy,
});
const INK = VIRAL_TITLE_LOOK.inkBord;
const SHADOW_PASSES: Record<ViralShadow, ViralUnderPass[]> = {
  none: [],
  soft: [up('black', 0.075, 0.085, 0.93)],
  wide: [up('black', 0.11, 0.16, 0.9)],
  halo: [up('black', 0.16, 0.22, 0.62)],
  // A faint halo so the letters still read on a bright picture, then the offset copy
  hard: [up('black', 0.03, 0.05, 0.56), up('black', INK, 0, 0.875, 0.05, 0.06)],
  drop: [up('black', 0.03, 0.05, 0.5), up('black', 0.02, 0.045, 0.85, 0.035, 0.055)],
  long: [
    up('black', 0.03, 0.05, 0.5),
    ...[5, 4, 3, 2, 1].map((k) => up('black', INK, 0, 0.92, 0.017 * k, 0.02 * k)),
  ],
  retro: [up('black', 0.035, 0.05, 0.6), up('other_deep', INK, 0, 1, 0.04, 0.05)],
  glow: [up('black', 0.05, 0.07, 0.78), up('word', 0.05, 0.12, 0.69)],
  // The last piece is a faint dark line hugging the letters: without it a white word on its own white glow
  // cannot be read over a bright picture
  neon: [
    up('black', 0.04, 0.06, 0.6),
    up('word', 0.07, 0.16, 0.75),
    up('word', 0.03, 0.05, 0.9),
    up('black', 0.014, 0.012, 0.55),
  ],
  glow_white: [up('black', 0.05, 0.07, 0.6), up('white', 0.05, 0.12, 0.7)],
};
const OUTLINE_PASSES: Record<ViralOutline, ViralUnderPass[]> = {
  none: [],
  hairline: [up('black', 0.016)],
  thin: [up('black', 0.032)],
  medium: [up('black', 0.048)],
  thick: [up('black', 0.065)],
  heavy: [up('black', 0.095)],
  soft: [up('black', 0.05, 0.02, 0.95)],
  white: [up('black', 0.058), up('white', 0.036)],
  accent: [up('black', 0.062), up('other', 0.04)],
  double: [up('black', 0.092), up('word', 0.064), up('black', 0.032)],
  double_white: [up('black', 0.092), up('white', 0.064), up('black', 0.032)],
};
/** Everything drawn under a word of the title, bottom first: the shadow's pieces, then the outline's. */
export function viralTitleUnderPasses(shadow: ViralShadow, outline: ViralOutline): ViralUnderPass[] {
  return [...(SHADOW_PASSES[shadow] || []), ...(OUTLINE_PASSES[outline] || [])];
}
/** How far from the letters the pieces under them reach, in title units (room to leave around each word). */
export function viralTitleUnderReach(shadow: ViralShadow, outline: ViralOutline): number {
  return viralTitleUnderPasses(shadow, outline).reduce(
    (acc, p) => Math.max(acc, p.bord + 2.6 * p.blur + Math.max(Math.abs(p.dx), Math.abs(p.dy))),
    0
  );
}
/** Hex colour of a piece under a word. `otherHex` is the title's other colour (black when both are alike). */
export function viralUnderInkHex(ink: ViralUnderInk, wordHex: string, otherHex: string): string {
  if (ink === 'white') return '#FFFFFF';
  if (ink === 'word') return wordHex;
  if (ink === 'other') return colorsDiffer(wordHex, otherHex) ? otherHex : '#000000';
  // A deeper tone of the other colour, so a shadow made of it never competes with the letters
  if (ink === 'other_deep') return colorsDiffer(wordHex, otherHex) ? viralDarken(otherHex, 0.62) : '#000000';
  return '#000000';
}

// --- Textures made of a regular pattern (drawn alike by the render and by the page) ---------------------------

/**
 * Sizes of the pattern textures, in title units, for a strength `a` (see viralTextureStrength: 0–0.625).
 * halftone: round holes every `period`, `radius` wide. lines: horizontal gaps `gap` tall every `period`.
 * hatch: the same gaps, leaning 45°.
 */
export function viralPatternTexture(texture: ViralTexture, a: number): { period: number; radius: number; gap: number } | null {
  const amt = Math.max(0, Math.min(0.625, a));
  if (amt <= 0) return null;
  if (texture === 'halftone') {
    const period = 0.085;
    return { period, radius: 0.43 * period * Math.sqrt(amt), gap: 0 };
  }
  if (texture === 'lines') {
    const period = 0.062;
    return { period, radius: 0, gap: period * (0.06 + 0.5 * amt) };
  }
  if (texture === 'hatch') {
    const period = 0.07;
    return { period, radius: 0, gap: period * (0.06 + 0.46 * amt) };
  }
  return null;
}

// --- How the title comes in ----------------------------------------------------------------------------------

/** When word `k` of `wordCount` starts to come in and how long it takes (seconds from the clip's start). */
export function viralTitleEntrance(anim: ViralTitleAnim, k: number, wordCount: number): { startSec: number; durSec: number } {
  const n = Math.max(1, wordCount);
  const each = (maxStep: number, wholeSec: number, durSec: number) => ({
    startSec: Number((k * Math.min(maxStep, wholeSec / n)).toFixed(3)),
    durSec,
  });
  switch (anim) {
    case 'words':
      return each(0.13, 1.4, 0.22);
    case 'typewriter':
      return each(0.15, 1.6, 0.04);
    case 'slide':
    case 'slide_right':
      return each(0.09, 1.2, 0.45);
    case 'zoom':
      return each(0.11, 1.3, 0.26);
    case 'wipe':
      return each(0.1, 1.3, 0.36);
    case 'blur':
      return each(0.1, 1.3, 0.55);
    case 'rise':
    case 'fall':
      return each(0.09, 1.2, 0.45);
    case 'grow':
      return each(0.11, 1.3, 0.32);
    case 'unfold':
      return each(0.1, 1.3, 0.36);
    case 'bounce':
      return each(0.12, 1.4, 0.38);
    default:
      return { startSec: 0, durSec: 0.25 };
  }
}
/** "slide": how far to the side a word starts, as a fraction of the frame width */
export const VIRAL_TITLE_SLIDE_FRAC = 0.2;
/** "zoom": how much bigger a word starts (1.7 = 70% bigger) */
export const VIRAL_TITLE_ZOOM_FROM = 1.7;
/** "blur": blur radius at the start, in title units (League Gothic font sizes) */
export const VIRAL_TITLE_BLUR_UNITS = 0.045;
/** "rise" / "fall": how far below / above a word starts, as a fraction of the frame width */
export const VIRAL_TITLE_RISE_FRAC = 0.07;
/** "grow": the size a word starts at */
export const VIRAL_TITLE_GROW_FROM = 0.35;
/** "bounce": the size a word starts at, the size it overshoots to, and the share of its time spent growing */
export const VIRAL_TITLE_BOUNCE = { from: 0.3, peak: 1.2, upTo: 0.55 } as const;
/** "unfold": the height a word starts at (it opens from its middle line) */
export const VIRAL_TITLE_UNFOLD_FROM = 0.04;

/** How a word of the title looks at one instant: what the page draws and the render's filters follow. */
export interface ViralTitleWordState {
  opacity: number;
  /** Sideways and downwards shift, as fractions of the frame width */
  shiftFrac: number;
  shiftYFrac: number;
  scale: number;
  /** Height on top of `scale` (1 = the same as the width) */
  scaleY: number;
  /** Share of the word shown, counted from its left edge (`revealFrom` 'left') or hidden from it ('right') */
  reveal: number;
  revealFrom: 'left' | 'right';
  blurUnits: number;
}
export const VIRAL_TITLE_WORD_REST: ViralTitleWordState = {
  opacity: 1,
  shiftFrac: 0,
  shiftYFrac: 0,
  scale: 1,
  scaleY: 1,
  reveal: 1,
  revealFrom: 'left',
  blurUnits: 0,
};

/**
 * How word `k` looks at clip second `t` while it comes in: opacity, shift (fractions of the frame width),
 * size, the share of the word already revealed from the left, and blur (title units).
 * The page draws exactly this; the render's filters follow the same curves.
 */
export function viralTitleEntranceState(anim: ViralTitleAnim, k: number, wordCount: number, t: number): ViralTitleWordState {
  const { startSec, durSec } = viralTitleEntrance(anim, k, wordCount);
  const p = Math.max(0, Math.min(1, (t - startSec) / Math.max(0.001, durSec)));
  const rest = VIRAL_TITLE_WORD_REST;
  if (t < startSec) return { ...rest, opacity: 0 };
  if (p >= 1) return rest;
  const fadeOver = (sec: number) => Math.max(0, Math.min(1, (t - startSec) / sec));
  const out3 = Math.pow(1 - p, 3);
  switch (anim) {
    case 'slide':
      return { ...rest, opacity: fadeOver(0.2), shiftFrac: -VIRAL_TITLE_SLIDE_FRAC * out3 };
    case 'slide_right':
      return { ...rest, opacity: fadeOver(0.2), shiftFrac: VIRAL_TITLE_SLIDE_FRAC * out3 };
    case 'rise':
      return { ...rest, opacity: fadeOver(0.2), shiftYFrac: VIRAL_TITLE_RISE_FRAC * out3 };
    case 'fall':
      return { ...rest, opacity: fadeOver(0.2), shiftYFrac: -VIRAL_TITLE_RISE_FRAC * out3 };
    case 'zoom':
      return { ...rest, opacity: fadeOver(0.1), scale: 1 + (VIRAL_TITLE_ZOOM_FROM - 1) * (1 - p * p) };
    case 'grow':
      return { ...rest, opacity: fadeOver(0.12), scale: 1 + (VIRAL_TITLE_GROW_FROM - 1) * out3 };
    case 'bounce': {
      const B = VIRAL_TITLE_BOUNCE;
      const scale = p < B.upTo ? B.from + (B.peak - B.from) * (p / B.upTo) : B.peak + (1 - B.peak) * ((p - B.upTo) / (1 - B.upTo));
      return { ...rest, opacity: fadeOver(0.1), scale };
    }
    case 'unfold':
      return { ...rest, opacity: fadeOver(0.06), scaleY: VIRAL_TITLE_UNFOLD_FROM + (1 - VIRAL_TITLE_UNFOLD_FROM) * (1 - out3) };
    case 'wipe':
      return { ...rest, reveal: p };
    case 'blur':
      return { ...rest, opacity: fadeOver(0.2), blurUnits: VIRAL_TITLE_BLUR_UNITS * (1 - p) };
    default:
      return { ...rest, opacity: p };
  }
}

// --- How the big title becomes the small line ------------------------------------------------------------------

/**
 * A transition of the title from big to small. 'glide': every word travels to its place in the small line while
 * it shrinks (`ease` is the curve; `arc` bends the path). 'swap': the big word leaves (`out`) and the same word,
 * already small, arrives at its place (`in`).
 */
export interface ViralShrinkSpec {
  kind: 'glide' | 'swap';
  /** Seconds one word takes, and how long after the previous word each one starts */
  durSec: number;
  staggerSec: number;
  ease: 'smooth' | 'back' | 'out';
  arc: boolean;
  swap: 'fade' | 'zoom' | 'wipe' | 'slide' | 'drop' | 'cut';
}
const shrinkSpec = (patch: Partial<ViralShrinkSpec>): ViralShrinkSpec => ({
  kind: 'glide',
  durSec: 0.6,
  staggerSec: 0.04,
  ease: 'smooth',
  arc: false,
  swap: 'fade',
  ...patch,
});
const SHRINK_SPECS: Record<ViralTitleShrink, ViralShrinkSpec> = {
  glide: shrinkSpec({}),
  together: shrinkSpec({ staggerSec: 0 }),
  arc: shrinkSpec({ arc: true, durSec: 0.7 }),
  bounce: shrinkSpec({ ease: 'back', durSec: 0.7 }),
  snap: shrinkSpec({ ease: 'out', durSec: 0.28, staggerSec: 0.025 }),
  slow: shrinkSpec({ durSec: 1.2, staggerSec: 0.06 }),
  fade: shrinkSpec({ kind: 'swap', swap: 'fade', durSec: 0.7, staggerSec: 0 }),
  zoom: shrinkSpec({ kind: 'swap', swap: 'zoom', durSec: 0.6, staggerSec: 0.03 }),
  wipe: shrinkSpec({ kind: 'swap', swap: 'wipe', durSec: 0.7, staggerSec: 0.04 }),
  slide: shrinkSpec({ kind: 'swap', swap: 'slide', durSec: 0.7, staggerSec: 0.04 }),
  drop: shrinkSpec({ kind: 'swap', swap: 'drop', durSec: 0.7, staggerSec: 0.04 }),
  cut: shrinkSpec({ kind: 'swap', swap: 'cut', durSec: 0.16, staggerSec: 0.08 }),
};
export function viralTitleShrinkSpec(anim: ViralTitleShrink | undefined | null): ViralShrinkSpec {
  return SHRINK_SPECS[(anim || 'glide') as ViralTitleShrink] || SHRINK_SPECS.glide;
}
/** 'swap': the share of a word's time its big copy takes to leave, and the moment its small copy starts */
export const VIRAL_SHRINK_SWAP = { outShare: 0.5, inAt: 0.42 } as const;
/** 'swap' moves: sideways / downwards travel as fractions of the frame width, and the sizes of "zoom" */
export const VIRAL_SHRINK_MOVE = { slideFrac: 0.16, dropFrac: 0.06, zoomOutTo: 0.6, zoomInFrom: 1.5 } as const;
/** The curve of a glide for a progress 0–1: `x` moves it sideways and sizes it, `y` moves it up */
export function viralShrinkEase(spec: ViralShrinkSpec, p: number): { x: number; y: number } {
  const q = Math.max(0, Math.min(1, p));
  let e = q * q * (3 - 2 * q);
  if (spec.ease === 'back') e = 1 + 2.70158 * Math.pow(q - 1, 3) + 1.70158 * Math.pow(q - 1, 2);
  else if (spec.ease === 'out') e = 1 - Math.pow(1 - q, 3);
  return { x: e, y: spec.arc ? e * e : e };
}

export interface ViralTitleShrinkState {
  /** 0 → 1: how far the big word has travelled to its place in the small line (sideways and size / upwards) */
  travelX: number;
  travelY: number;
  /** The big word on top of its travel, and the small copy that arrives ('swap' only; hidden otherwise) */
  big: ViralTitleWordState;
  small: ViralTitleWordState;
}
/**
 * How word `k` looks at clip second `t` during the change from the big title to the small line.
 * `morph` is when it happens (see computeViralTitleTimeline). The page draws exactly this; the render's filters
 * follow the same curves.
 */
export function viralTitleShrinkState(
  anim: ViralTitleShrink | undefined | null,
  k: number,
  t: number,
  morph: { startSec: number; durSec: number; staggerSec: number } | null
): ViralTitleShrinkState {
  const rest = VIRAL_TITLE_WORD_REST;
  const hidden: ViralTitleWordState = { ...rest, opacity: 0 };
  if (!morph) return { travelX: 0, travelY: 0, big: rest, small: hidden };
  const spec = viralTitleShrinkSpec(anim);
  const t0 = morph.startSec + k * morph.staggerSec;
  const p = Math.max(0, Math.min(1, (t - t0) / Math.max(0.001, morph.durSec)));
  if (spec.kind === 'glide') {
    const e = viralShrinkEase(spec, p);
    return { travelX: e.x, travelY: e.y, big: rest, small: hidden };
  }
  const S = VIRAL_SHRINK_SWAP;
  const M = VIRAL_SHRINK_MOVE;
  // 0 → 1 while the big word leaves, and while the small one arrives
  const po = Math.max(0, Math.min(1, p / S.outShare));
  const pi = Math.max(0, Math.min(1, (p - S.inAt) / (1 - S.inAt)));
  const big: ViralTitleWordState = po >= 1 ? hidden : { ...rest };
  const small: ViralTitleWordState = pi <= 0 && t < t0 + morph.durSec * S.inAt ? hidden : { ...rest };
  if (po > 0 && po < 1) {
    big.opacity = 1 - po;
    if (spec.swap === 'zoom') big.scale = 1 + (M.zoomOutTo - 1) * po;
    else if (spec.swap === 'slide') big.shiftFrac = -M.slideFrac * po * po;
    else if (spec.swap === 'drop') big.shiftYFrac = M.dropFrac * po * po;
    else if (spec.swap === 'wipe') {
      big.opacity = 1;
      big.reveal = po;
      big.revealFrom = 'right';
    } else if (spec.swap === 'cut') big.opacity = 1;
  }
  if (pi > 0 && pi < 1) {
    const out3 = Math.pow(1 - pi, 3);
    small.opacity = Math.min(1, pi * 2.5);
    if (spec.swap === 'fade') small.opacity = pi;
    else if (spec.swap === 'zoom') small.scale = 1 + (M.zoomInFrom - 1) * (1 - pi * pi);
    else if (spec.swap === 'slide') small.shiftFrac = M.slideFrac * out3;
    else if (spec.swap === 'drop') small.shiftYFrac = -M.dropFrac * out3;
    else if (spec.swap === 'wipe') {
      small.opacity = 1;
      small.reveal = pi;
    } else if (spec.swap === 'cut') small.opacity = 1;
  }
  return { travelX: 0, travelY: 0, big, small };
}

// --- The captions' edge and their animations --------------------------------------------------------------------

/**
 * The captions' edge: its thickness, blur and shadow distance as fractions of the caption's font size (the
 * Arial Black size with capitals as tall), whether the edge takes a dark tone of the caption colour, and how
 * strong the shadow is (0–1).
 */
export interface ViralCaptionEdgeSpec {
  bord: number;
  blur: number;
  shadow: number;
  shadowOpacity: number;
  tinted: boolean;
}
const CAPTION_EDGES: Record<ViralCaptionEdge, ViralCaptionEdgeSpec> = {
  classic: { bord: 0.09, blur: 0, shadow: 0.05, shadowOpacity: 0.5, tinted: false },
  thin: { bord: 0.05, blur: 0, shadow: 0.03, shadowOpacity: 0.5, tinted: false },
  thick: { bord: 0.13, blur: 0, shadow: 0.05, shadowOpacity: 0.5, tinted: false },
  heavy: { bord: 0.18, blur: 0, shadow: 0.06, shadowOpacity: 0.5, tinted: false },
  border: { bord: 0.09, blur: 0, shadow: 0, shadowOpacity: 0, tinted: false },
  soft: { bord: 0.085, blur: 0.035, shadow: 0, shadowOpacity: 0, tinted: false },
  halo: { bord: 0.14, blur: 0.09, shadow: 0, shadowOpacity: 0, tinted: false },
  hard_shadow: { bord: 0.05, blur: 0, shadow: 0.11, shadowOpacity: 1, tinted: false },
  tinted: { bord: 0.09, blur: 0, shadow: 0.05, shadowOpacity: 0.5, tinted: true },
  shadow: { bord: 0.022, blur: 0, shadow: 0.07, shadowOpacity: 0.85, tinted: false },
};
export function viralCaptionEdgeSpec(edge: ViralCaptionEdge | undefined | null): ViralCaptionEdgeSpec {
  return CAPTION_EDGES[(edge || 'classic') as ViralCaptionEdge] || CAPTION_EDGES.classic;
}
/** `hex` mixed with black: `keep` (0–1) of the colour stays */
export function viralDarken(hex: string, keep: number): string {
  const rgb = parseViralHex(hex) || [255, 255, 255];
  return toHex(rgb.map((v) => v * Math.max(0, Math.min(1, keep))) as [number, number, number]);
}
/** Colour of the captions' edge for a design */
export function viralCaptionEdgeHex(edge: ViralCaptionEdge | undefined | null, captionHex: string): string {
  return viralCaptionEdgeSpec(edge).tinted ? viralDarken(captionHex, 0.26) : '#000000';
}
/** "dim": the colour of the words that are not being said */
export const viralCaptionDimHex = (captionHex: string): string => viralDarken(captionHex, 0.5);
/** Numbers of the caption animations shared by the render and the page */
export const VIRAL_CAPTION_ANIM = {
  /** "outline": the spoken word's edge next to the usual one */
  outlineGrow: 1.4,
  /** "glow": edge and blur of the spoken word's glow, as fractions of the caption's font size */
  glowBord: 0.085,
  glowBlur: 0.07,
  /** "slant": how far the spoken word leans (shear; 0.2 ≈ 11°) */
  slant: 0.2,
  /** "stretch": the spoken word's height */
  stretchY: 1.28,
  /** "reveal": the size a word appears at before settling (in 0.12 s) */
  revealFrom: 1.14,
} as const;
