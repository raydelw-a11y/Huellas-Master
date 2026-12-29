/**
 * Shared brand-safety lexical detector & natural-phrase replacement helper (EN + ES).
 * Pure module (zero Node/DOM/app imports) usable from `src/`, `server/`, and `tests/`.
 *
 * Raydel's rule (12/29/2026):
 * - Forbidden death/kill words must NEVER appear in voice, subtitles, on-screen labels,
 *   titles, descriptions, hashtags, or pinned comments.
 * - Never simply delete a forbidden word: replace/propose natural equivalent phrases
 *   (e.g. "lost their lives", "lost his life", "passed away", "did not survive", "fatal").
 */

const WORD_PRE = '(?<![A-Za-zÁÉÍÓÚÜÑáéíóúüñ])';
const WORD_POST = '(?![A-Za-zÁÉÍÓÚÜÑáéíóúüñ])';

function buildBoundaryRegex(pattern: string): RegExp {
  return new RegExp(`${WORD_PRE}(?:${pattern})${WORD_POST}`, 'gi');
}

const FORBIDDEN_EN_WORDS = [
  'die',
  'dies',
  'died',
  'dying',
  'dead',
  'death',
  'deaths',
  'deadly',
  'kill',
  'kills',
  'killed',
  'killing',
] as const;

const FORBIDDEN_ES_WORDS = [
  'muerte',
  'muertes',
  'muerto',
  'muerta',
  'muertos',
  'muertas',
] as const;

const FORBIDDEN_WORDS_SET = new Set<string>([...FORBIDDEN_EN_WORDS, ...FORBIDDEN_ES_WORDS]);

const FORBIDDEN_WORD_REGEX = buildBoundaryRegex(
  [...FORBIDDEN_EN_WORDS, ...FORBIDDEN_ES_WORDS].join('|')
);

const HASHTAG_TOKEN_REGEX = /#([A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9_]+)/g;

// Unambiguous longer forbidden roots safe to detect/replace inside concatenated hashtags
// (e.g. #DEATHTOLL, #KILLEDINACTION, #SOLDIERSKILLED, #WHODIED, #DEADORALIVE, #10deadatsea,
// #LAMUERTE). Uses explicit linguistic guards so harmless words like #SkilledWorker,
// #UNSKILLED, #RESKILLED, #DEADLINE, #DEADLOCK, #StudiedHistory are never falsely flagged.
const CONCAT_SAFE_SKILLED_PREFIX_RE = /(?:^|[^a-z]|un|re|up|out|over|under|semi|non|mis|de|pre|multi|well|highly)s$/i;
const CONCAT_DIED_PREFIX_RE = /(?:^|who|they|he|she|we|you|men|women|people|workers|sailors|soldiers|crew|all|many|most|some|one|two|three|four|five|six|seven|eight|nine|ten|that|never|almost|nearly|just|then|later|finally|here|there|actually|really|also|already)$/i;
const CONCAT_DIED_SUFFIX_RE = /^(?:$|in|on|at|of|from|when|here|there|today|alone|young|first|last|before|after|for|with|by)/i;
const CONCAT_DEAD_PREFIX_RE = /(?:^|un|the|half|left|are|is|was|were|be|found|left|playing|drop|shot|born|already|nearly|almost)$/i;
const CONCAT_DEAD_SUFFIX_RE = /^(?:$|or|at|in|on|by|to|for|man|men|woman|women|body|bodies|end|zone|sea|air|silence|heat|wrong|last|now|here|there|before|after|alive|alone)/i;

const CONCAT_HASHTAG_CANDIDATE_RE = /(deaths?|deadly|killing|killed|died|dead|muertes?|muert[oa]s?)/gi;

function isForbiddenConcatHit(segment: string, match: string, offset: number): string | null {
  const low = match.toLowerCase();
  const before = segment.slice(0, offset);
  const after = segment.slice(offset + match.length);
  if (low === 'killed') {
    return CONCAT_SAFE_SKILLED_PREFIX_RE.test(before) ? null : 'Fallen';
  }
  if (low === 'died') {
    return CONCAT_DIED_PREFIX_RE.test(before) && CONCAT_DIED_SUFFIX_RE.test(after) ? 'Fallen' : null;
  }
  if (low === 'dead') {
    return CONCAT_DEAD_PREFIX_RE.test(before) && CONCAT_DEAD_SUFFIX_RE.test(after) ? 'Fallen' : null;
  }
  if (/^deaths?$/i.test(low)) return 'LivesLost';
  if (low === 'deadly') return 'Fatal';
  if (low === 'killing') return 'Tragedy';
  if (/^muertes?$/i.test(low)) return 'PerdidaFatal';
  if (low === 'muertos') return 'Fallecidos';
  if (low === 'muertas') return 'Fallecidas';
  if (low === 'muerto') return 'Fallecido';
  if (low === 'muerta') return 'Fallecida';
  return null;
}

function matchConcatReplacementCase(hit: string, rep: string): string {
  const letters = hit.replace(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g, '');
  if (letters.length >= 2 && letters === letters.toUpperCase()) return rep.toUpperCase();
  if (hit[0] && hit[0] === hit[0].toLowerCase()) return rep.charAt(0).toLowerCase() + rep.slice(1);
  return rep;
}

const HASHTAG_REPLACEMENTS: Array<[RegExp, string]> = [
  [/^deaths$/i, 'LivesLost'],
  [/^death$/i, 'LivesLost'],
  [/^deadly$/i, 'Fatal'],
  [/^dead$/i, 'Fallen'],
  [/^died$/i, 'Fallen'],
  [/^dying$/i, 'Peril'],
  [/^dies$/i, 'Peril'],
  [/^die$/i, 'Peril'],
  [/^killed$/i, 'Fallen'],
  [/^killing$/i, 'Tragedy'],
  [/^kills$/i, 'Tragedy'],
  [/^kill$/i, 'Tragedy'],
  [/^muertes$/i, 'PerdidasHumanas'],
  [/^muerte$/i, 'PerdidaFatal'],
  [/^muertos$/i, 'Caidos'],
  [/^muertas$/i, 'Caidas'],
  [/^muerto$/i, 'Caido'],
  [/^muerta$/i, 'Caida'],
];

const EN_BRAND_SAFE_RULES: Array<[RegExp, string]> = [
  // Multi-word natural-phrase substitutions first (most specific first).
  [buildBoundaryRegex("didn['’]t\\s+die"), 'survived'],
  [buildBoundaryRegex('did\\s+not\\s+die'), 'survived'],
  [buildBoundaryRegex('never\\s+died'), 'survived'],
  [buildBoundaryRegex('almost\\s+died'), 'barely survived'],
  [buildBoundaryRegex('nearly\\s+died'), 'barely survived'],
  [buildBoundaryRegex("wouldn['’]t\\s+die"), "wouldn't fall"],
  [buildBoundaryRegex('would\\s+not\\s+die'), 'would not fall'],
  [buildBoundaryRegex('would\\s+die'), 'would not survive'],
  [buildBoundaryRegex('could\\s+die'), 'could lose their life'],
  [buildBoundaryRegex('will\\s+die'), 'will not survive'],
  [buildBoundaryRegex('going\\s+to\\s+die'), 'not going to survive'],
  [buildBoundaryRegex('left\\s+to\\s+die'), 'left behind'],
  [buildBoundaryRegex('to\\s+die'), 'to lose their lives'],
  [buildBoundaryRegex('they\\s+died\\s+(?:of|from)'), 'they passed away from'],
  [buildBoundaryRegex('he\\s+died\\s+(?:of|from)'), 'he passed away from'],
  [buildBoundaryRegex('she\\s+died\\s+(?:of|from)'), 'she passed away from'],
  [buildBoundaryRegex('they\\s+died'), 'they lost their lives'],
  [buildBoundaryRegex('he\\s+died'), 'he lost his life'],
  [buildBoundaryRegex('she\\s+died'), 'she lost her life'],
  [buildBoundaryRegex('men\\s+died'), 'men lost their lives'],
  [buildBoundaryRegex('people\\s+died'), 'people lost their lives'],
  [buildBoundaryRegex('workers\\s+died'), 'workers lost their lives'],
  [buildBoundaryRegex('soldiers\\s+died'), 'soldiers lost their lives'],
  [buildBoundaryRegex('sailors\\s+died'), 'sailors lost their lives'],
  [buildBoundaryRegex('died\\s+(?:of|from)'), 'passed away from'],
  [buildBoundaryRegex('died\\s+in'), 'lost their lives in'],
  [buildBoundaryRegex('died\\s+on'), 'lost their life on'],
  [buildBoundaryRegex('died\\s+at'), 'passed away at'],
  [buildBoundaryRegex('died\\s+when'), 'lost their lives when'],
  [buildBoundaryRegex('they\\s+were\\s+killed'), 'they lost their lives'],
  [buildBoundaryRegex('he\\s+was\\s+killed'), 'he lost his life'],
  [buildBoundaryRegex('she\\s+was\\s+killed'), 'she lost her life'],
  [buildBoundaryRegex('was\\s+killed'), 'lost their life'],
  [buildBoundaryRegex('were\\s+killed'), 'lost their lives'],
  [buildBoundaryRegex('got\\s+killed'), 'lost their life'],
  [buildBoundaryRegex('been\\s+killed'), 'lost their lives'],
  [buildBoundaryRegex('killed\\s+them'), 'took their lives'],
  [buildBoundaryRegex('killed\\s+him'), 'took his life'],
  [buildBoundaryRegex('killed\\s+her'), 'took her life'],
  [buildBoundaryRegex('killed\\s+us'), 'took our lives'],
  [buildBoundaryRegex('killed\\s+me'), 'took my life'],
  [buildBoundaryRegex('they\\s+die'), 'they do not survive'],
  [buildBoundaryRegex('we\\s+die'), 'we do not survive'],
  [buildBoundaryRegex('you\\s+die'), 'you do not survive'],
  [buildBoundaryRegex('he\\s+dies'), 'he does not survive'],
  [buildBoundaryRegex('she\\s+dies'), 'she does not survive'],
  [buildBoundaryRegex('death\\s+toll'), 'number of lives lost'],
  [buildBoundaryRegex('to\\s+death'), 'to the very end'],
  [buildBoundaryRegex('dead\\s+end'), 'closed path'],
  [buildBoundaryRegex('dead\\s+silence'), 'complete silence'],
  [buildBoundaryRegex('dead\\s+bodies'), 'lifeless bodies'],
  [buildBoundaryRegex('dead\\s+body'), 'lifeless body'],
  [buildBoundaryRegex('the\\s+dead'), 'those who lost their lives'],
  // Single-word natural-phrase substitutions.
  [buildBoundaryRegex('deadly'), 'fatal'],
  [buildBoundaryRegex('deaths'), 'losses of life'],
  [buildBoundaryRegex('death'), 'fatal loss'],
  [buildBoundaryRegex('died'), 'passed away'],
  [buildBoundaryRegex('dying'), 'not surviving'],
  [buildBoundaryRegex('dies'), 'does not survive'],
  [buildBoundaryRegex('die'), 'not survive'],
  [buildBoundaryRegex('dead'), 'lifeless'],
  [buildBoundaryRegex('killed'), 'claimed the lives of'],
  [buildBoundaryRegex('kills'), 'claims lives'],
  [buildBoundaryRegex('killing'), 'claiming lives'],
  [buildBoundaryRegex('kill'), 'claim lives'],
];

const ES_SUGGESTION_RULES: Array<[RegExp, string]> = [
  [buildBoundaryRegex('pena\\s+de\\s+muerte'), 'pena capital'],
  [buildBoundaryRegex('causa\\s+de\\s+muerte'), 'causa de fallecimiento'],
  [buildBoundaryRegex('la\\s+muerte\\s+de'), 'el fallecimiento de'],
  [buildBoundaryRegex('su\\s+muerte'), 'su fallecimiento'],
  [buildBoundaryRegex('de\\s+muerte'), 'de fallecimiento'],
  [buildBoundaryRegex('muertes'), 'pérdidas de vidas'],
  [buildBoundaryRegex('muerte'), 'pérdida de vida'],
  [buildBoundaryRegex('muertos'), 'fallecidos'],
  [buildBoundaryRegex('muertas'), 'fallecidas'],
  [buildBoundaryRegex('muerto'), 'fallecido'],
  [buildBoundaryRegex('muerta'), 'fallecida'],
];

function matchCase(source: string, replacement: string): string {
  if (!source) return replacement;
  const letters = source.replace(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g, '');
  if (letters.length >= 2 && letters === letters.toUpperCase()) {
    return replacement.toUpperCase();
  }
  const first = source.charAt(0);
  if (first && first === first.toUpperCase() && first !== first.toLowerCase()) {
    return replacement.charAt(0).toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

function splitCamelCaseSegments(body: string): string[] {
  return body
    .split(/(?<=[0-9])(?=[A-Za-zÁÉÍÓÚÜÑáéíóúüñ])|(?<=[A-Za-zÁÉÍÓÚÜÑáéíóúüñ])(?=[0-9])|(?<=[a-z0-9áéíóúüñ])(?=[A-ZÁÉÍÓÚÜÑ])|(?<=[A-ZÁÉÍÓÚÜÑ])(?=[A-ZÁÉÍÓÚÜÑ][a-záéíóúüñ])|_/)
    .filter(Boolean);
}

function sanitizeHashtagBodies(text: string): string {
  return text.replace(HASHTAG_TOKEN_REGEX, (_full, body: string) => {
    const parts = body.split(/((?<=[0-9])(?=[A-Za-zÁÉÍÓÚÜÑáéíóúüñ])|(?<=[A-Za-zÁÉÍÓÚÜÑáéíóúüñ])(?=[0-9])|(?<=[a-z0-9áéíóúüñ])(?=[A-ZÁÉÍÓÚÜÑ])|(?<=[A-ZÁÉÍÓÚÜÑ])(?=[A-ZÁÉÍÓÚÜÑ][a-záéíóúüñ])|_)/);
    const cleaned = parts.map((part) => {
      if (!part || part === '_') return part;
      for (const [re, rep] of HASHTAG_REPLACEMENTS) {
        if (re.test(part)) {
          const letters = part.replace(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g, '');
          if (letters.length >= 2 && letters === letters.toUpperCase()) return rep.toUpperCase();
          if (part[0] && part[0] === part[0].toLowerCase()) return rep.charAt(0).toLowerCase() + rep.slice(1);
          return rep;
        }
      }
      return part.replace(CONCAT_HASHTAG_CANDIDATE_RE, (hit, _g1, offset: number) => {
        const rep = isForbiddenConcatHit(part, hit, offset);
        return rep ? matchConcatReplacementCase(hit, rep) : hit;
      });
    });
    return `#${cleaned.join('')}`;
  });
}

/**
 * Returns unique forbidden death/kill words found (lowercased, preserving first-seen order).
 * Matches whole words in prose (including `#death`, `#muerte`) and CamelCase segments inside hashtags
 * (e.g. `#DeathToll`), while never matching unrelated words like `diet`, `studied`, `skilled`, `medieval`.
 */
export function findForbiddenEditorialWords(text: unknown): string[] {
  const src = String(text ?? '');
  if (!src) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (w: string) => {
    const key = w.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(key);
    }
  };

  FORBIDDEN_WORD_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FORBIDDEN_WORD_REGEX.exec(src)) !== null) {
    add(m[0]);
  }

  HASHTAG_TOKEN_REGEX.lastIndex = 0;
  let hm: RegExpExecArray | null;
  while ((hm = HASHTAG_TOKEN_REGEX.exec(src)) !== null) {
    for (const seg of splitCamelCaseSegments(hm[1])) {
      const low = seg.toLowerCase();
      if (FORBIDDEN_WORDS_SET.has(low)) add(low);
      CONCAT_HASHTAG_CANDIDATE_RE.lastIndex = 0;
      let rm: RegExpExecArray | null;
      while ((rm = CONCAT_HASHTAG_CANDIDATE_RE.exec(seg)) !== null) {
        if (isForbiddenConcatHit(seg, rm[1], rm.index)) add(rm[1]);
      }
    }
  }
  return found;
}

/**
 * Replaces forbidden English death/kill words with natural equivalent phrases,
 * preserving letter case and CamelCase hashtag structure.
 */
export function sanitizeBrandSafeEnglishText(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') return rawText || '';
  let out = sanitizeHashtagBodies(rawText);
  for (const [regex, replacement] of EN_BRAND_SAFE_RULES) {
    out = out.replace(regex, (matched) => matchCase(matched, replacement));
  }
  return out;
}

/**
 * Suggests a natural equivalent replacement for both English and Spanish forbidden words.
 * Safe to call standalone from server validators and blocking error messages.
 */
export function suggestBrandSafeReplacement(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') return rawText || '';
  let out = sanitizeBrandSafeEnglishText(rawText);
  for (const [regex, replacement] of ES_SUGGESTION_RULES) {
    out = out.replace(regex, (matched) => matchCase(matched, replacement));
  }
  return out;
}

export interface ForbiddenWordsFinding {
  where: string;
  words: string[];
  suggestion: string;
}

/** Checks labeled text fields and returns findings with suggested natural-phrase replacements. */
export function checkTextsForForbiddenWords(
  entries: Array<{ where: string; text: unknown }>
): ForbiddenWordsFinding[] {
  const out: ForbiddenWordsFinding[] = [];
  for (const entry of entries) {
    const text = String(entry?.text ?? '').trim();
    if (!text) continue;
    const words = findForbiddenEditorialWords(text);
    if (words.length > 0) {
      out.push({
        where: entry.where,
        words,
        suggestion: suggestBrandSafeReplacement(text),
      });
    }
  }
  return out;
}
