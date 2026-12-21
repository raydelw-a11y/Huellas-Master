// Script against research (12/11/2026). Before the narration is recorded, every year, figure, name and quote
// of the voiceover script is looked up in the documentary's own research (Stage 1 Step 2 Deep Research and the
// Step 4 fact-check), so a datum Gemini changed while writing the script never reaches the voice. It is a plain
// text check that runs in the page (no Mac needed): what it cannot find is listed for review, never changed.
// Video 34: the voice said 1969 where the script and the research say 1973 (clip 37); this check covers the
// script side of that chain, the voice side is server/voiceCheck.ts.

export type ScriptFactKind = 'year' | 'number' | 'name' | 'quote' | 'flagged';

export interface ScriptFactIssue {
  id: string;
  kind: ScriptFactKind;
  /** 'error': almost surely a changed datum; 'review': worth a look (it may be common knowledge or a rounding) */
  severity: 'error' | 'review';
  /** The item as written in the script */
  text: string;
  /** The script sentence it sits in (shortened) */
  context: string;
  /** Spanish explanation for the producer */
  detail: string;
  /** Character offset of the item inside the script (to sort and to find its clip) */
  offset: number;
}

export interface ScriptFactCheckResult {
  issues: ScriptFactIssue[];
  checked: { years: number; numbers: number; names: number; quotes: number; flagged: number };
  /** Characters of research the script was compared with (0 = nothing to compare against) */
  researchChars: number;
}

const PAUSE_TAG_RE = /[\[{]\s*(?:pausa|pause|silencio)[^\]}]*[\]}]/gi;
const CITATION_RE = /\[\s*\d+(?:\s*[,–-]\s*\d+)*\s*\]/g;

const SCALE_WORDS: Record<string, number> = {
  thousand: 1e3,
  million: 1e6,
  millions: 1e6,
  billion: 1e9,
  billions: 1e9,
  mil: 1e3,
  millon: 1e6,
  millón: 1e6,
  millones: 1e6,
  'mil millones': 1e9,
};

const NUMBER_RE =
  /(\$|US\$|€|£)?\s?(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?)(?:\s?(%|por ciento|percent))?(?:\s+(mil millones|thousand|millions?|billions?|mil|mill[oó]n|millones))?/gi;

/** Reads a written figure into its value: "1,368" / "1.368" (thousands) / "11.8" / "11,8" (decimals). */
export function parseWrittenNumber(raw: string): number | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d{1,3}(?:([.,])\d{3})(?:\1\d{3})*$/.test(s)) return Number(s.replace(/[.,]/g, ''));
  if (/^\d{1,3}(?:,\d{3})+\.\d+$/.test(s)) return Number(s.replace(/,/g, ''));
  if (/^\d{1,3}(?:\.\d{3})+,\d+$/.test(s)) return Number(s.replace(/\./g, '').replace(',', '.'));
  if (/^\d+[.,]\d+$/.test(s)) return Number(s.replace(',', '.'));
  if (/^\d+$/.test(s)) return Number(s);
  return null;
}

interface FoundNumber {
  value: number;
  raw: string;
  offset: number;
  isYear: boolean;
  isTime: boolean;
  hasUnit: boolean;
}

function extractNumbers(text: string): FoundNumber[] {
  const out: FoundNumber[] = [];
  // Spanish scripts write 1,138 the way it is read: "mil 138"
  const milSkip = new Set<number>();
  const milRe = /(^|[^\d\s][^\S\n]*|[^\S\n])(mil)\s+(\d{1,3})\b(?![.,]\d)/gi;
  let mm: RegExpExecArray | null;
  while ((mm = milRe.exec(text))) {
    const before = text.slice(Math.max(0, mm.index - 4), mm.index + mm[1].length);
    if (/\d\s*$/.test(before)) continue;
    const at = mm.index + mm[1].length;
    const numAt = text.indexOf(mm[3], at + 3);
    milSkip.add(numAt);
    out.push({ value: 1000 + Number(mm[3]), raw: `mil ${mm[3]}`, offset: at, isYear: false, isTime: false, hasUnit: false });
  }
  NUMBER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUMBER_RE.exec(text))) {
    const [whole, currency, digits, percent, scaleWord] = m;
    const start = m.index + (whole.length - whole.trimStart().length);
    if (milSkip.has(start)) continue;
    const before = text.slice(Math.max(0, start - 1), start);
    const after = text.slice(m.index + whole.length, m.index + whole.length + 3);
    // Parts of a bigger token: "32B-32J", "B-5", "10048" postal codes stay figures, "4:00" is a clock time
    if (/[A-Za-z]/.test(before) || /^[A-Za-z]/.test(after)) continue;
    const isTime = /^:\d/.test(after) || /\d:$/.test(text.slice(Math.max(0, start - 3), start));
    const base = parseWrittenNumber(digits);
    if (base === null || !Number.isFinite(base)) continue;
    const scale = scaleWord ? SCALE_WORDS[scaleWord.toLowerCase().replace('ó', 'ó')] || 1 : 1;
    const value = base * scale;
    const isYear = !scaleWord && !percent && !currency && /^\d{4}$/.test(digits) && base >= 1000 && base <= 2099;
    out.push({
      value,
      raw: whole.trim(),
      offset: start,
      isYear,
      isTime,
      hasUnit: Boolean(currency || percent || scaleWord),
    });
  }
  return out;
}

/** True when the script figure x is the research value r rounded (935 for 935.7, 1.2 million for 1,190,000). */
function figureRoundsTo(r: number, x: number): boolean {
  if (!Number.isFinite(r) || !Number.isFinite(x) || x <= 0) return false;
  if (Number.isInteger(x) && !Number.isInteger(r) && (Math.floor(r) === x || Math.round(r) === x)) return true;
  if (x >= 1000 && Math.abs(r - x) / x <= 0.02) {
    // only when x has fewer significant digits than r (it is a rounding, not another figure)
    const sig = (v: number) => String(v).replace(/\.|0+$/g, '').replace(/^0+/, '').length;
    return sig(x) < sig(r);
  }
  return false;
}

function sentenceAround(text: string, offset: number): string {
  let s = offset;
  while (s > 0 && !/[.!?\n]/.test(text[s - 1])) s--;
  let e = offset;
  while (e < text.length && !/[.!?\n]/.test(text[e])) e++;
  const sentence = text.slice(s, Math.min(text.length, e + 1)).replace(/\s+/g, ' ').trim();
  return sentence.length > 220 ? `${sentence.slice(0, 217)}…` : sentence;
}

function foldAccents(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function wordsOf(text: string): string[] {
  return foldAccents(text.toLowerCase())
    .replace(/[’']/g, "'")
    .split(/[^a-z0-9ñ']+/i)
    .map((w) => w.replace(/^'+|'+$/g, '').replace(/'s$/, ''))
    .filter(Boolean);
}

/** Rough language of a text, to know whether names and quotes can be compared word for word. */
function guessLanguage(text: string): 'es' | 'en' {
  const w = wordsOf(text.slice(0, 20000));
  let en = 0;
  let es = 0;
  for (const x of w) {
    if (x === 'the' || x === 'and' || x === 'of' || x === 'was') en++;
    else if (x === 'el' || x === 'la' || x === 'de' || x === 'que' || x === 'los') es++;
  }
  return en > es ? 'en' : 'es';
}

const CAPITALIZED_COMMON = new Set(
  (
    'the a an in on at by for from to of and but or yet so as if when while after before during since until ' +
    'this that these those there here then once every each all some many most our their his her its it they ' +
    'we you he she one two three four five six seven eight nine ten no not never only just even still even ' +
    'right left inside outside below above beneath behind beyond across through between among standing looking ' +
    'what who why how where which whose would could should will can may might must did does do is are was were ' +
    'january february march april may june july august september october november december monday tuesday ' +
    'wednesday thursday friday saturday sunday level levels clip image chapter act ' +
    'el la los las un una unos unas en de del al y o pero si cuando mientras despues antes desde hasta este esta ' +
    'estos estas ese esa aquel aquella cada todo todos algunos nuestro nuestra su sus nunca solo aun aqui alli ' +
    'enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre lunes martes ' +
    'miercoles jueves viernes sabado domingo ano siglo dejanos cada aqui en'
  ).split(/\s+/)
);

// Nationality words are not names to look up ("a European technique", "on American soil")
const DEMONYMS = new Set(
  (
    'american americans european europeans african asian latin hispanic mexican cuban spanish english british ' +
    'french german italian dutch portuguese russian chinese japanese indian arab arabic jewish christian muslim ' +
    'roman greek egyptian aztec mayan inca catholic protestant irish scottish canadian brazilian argentine ' +
    'americano americana americanos europeo europea europeos africano asiatico latino hispano mexicano cubano ' +
    'espanol espanola espanoles ingles inglesa britanico frances francesa aleman italiano portugues ruso chino ' +
    'japones indio arabe judio cristiano musulman romano griego egipcio azteca maya inca catolico'
  ).split(/\s+/)
);

const NAME_CONNECTORS = new Set(['of', 'the', 'de', 'del', 'la', 'las', 'los', 'y', 'and', '&', 'van', 'von', 'da', 'di']);

// Words capitalized only because they open a sentence before a proper noun ("Defending Nassau", "Matching Lawes",
// "Despite Jamaica", "Aunque España") — never part of the proper name itself.
const SENTENCE_STARTER_COMMON = new Set(
  (
    'despite although meanwhile however according remember consider compare unlike amid alongside beside around ' +
    'within without toward towards nearly almost roughly earlier later today instead both neither either whether ' +
    'perhaps already soon finally eventually first second third next last across behind beyond beneath above below ' +
    'otra aunque mientras embargo ademas segun sobre hacia contra tras bajo ante cerca apenas casi luego pronto ' +
    'finalmente primero segundo tercero'
  ).split(/\s+/)
);
const SENTENCE_STARTER_SUFFIX_RE =
  /^(?:[A-Z][a-z]{3,}(?:ing|ly)|[A-ZÁÉÍÓÚÑ][a-záéíóúñ]{3,}(?:ando|iendo|mente))$/;

interface FoundName {
  text: string;
  words: string[];
  offset: number;
}

/** Sequences of capitalized words (proper names, places, institutions) as written in the script. */
function extractNames(text: string): FoundName[] {
  const out: FoundName[] = [];
  const tokenRe = /[A-Za-zÀ-ÿ0-9’'&.-]+/g;
  const tokens: Array<{ w: string; start: number; end: number; sentenceStart: boolean }> = [];
  let m: RegExpExecArray | null;
  let lastEnd = 0;
  while ((m = tokenRe.exec(text))) {
    const gap = text.slice(lastEnd, m.index);
    const prev = tokens[tokens.length - 1];
    const sentenceStart =
      !prev || /[.!?:\n«"“]/.test(gap) || /[.!?:]$/.test(prev.w) || /^["“«(]/.test(gap.trim());
    tokens.push({ w: m[0], start: m.index, end: m.index + m[0].length, sentenceStart });
    lastEnd = m.index + m[0].length;
  }
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    const core = t.w.replace(/[.’']+$/g, '').replace(/['’]s$/i, '');
    const isCap = /^[A-ZÀ-Ý]/.test(core) && !/^[A-ZÀ-Ý]$/.test(core);
    if (!isCap) {
      i++;
      continue;
    }
    const seq: typeof tokens = [t];
    let j = i + 1;
    while (j < tokens.length) {
      const n = tokens[j];
      const gap = text.slice(tokens[j - 1].end, n.start);
      if (/[,;:.!?()"“”«»\n—–]/.test(gap) || /[.,;:!?]$/.test(tokens[j - 1].w.replace(/\b[A-Z]\.$/, ''))) break;
      const nCore = n.w.replace(/[.’']+$/g, '').replace(/['’]s$/i, '');
      if (/^[A-ZÀ-Ý0-9]/.test(nCore)) {
        seq.push(n);
        j++;
        continue;
      }
      if (NAME_CONNECTORS.has(nCore.toLowerCase()) && j + 1 < tokens.length && /^[A-ZÀ-Ý]/.test(tokens[j + 1].w)) {
        seq.push(n);
        j++;
        continue;
      }
      break;
    }
    i = j;
    // A lone capitalized word that opens a sentence is just the sentence start
    let words = seq.map((s) => s.w.replace(/[.,;:’']+$/g, '').replace(/['’]s$/i, ''));
    while (
      words.length &&
      (CAPITALIZED_COMMON.has(foldAccents(words[0].toLowerCase())) ||
        (seq[0]?.sentenceStart &&
          words.length >= 2 &&
          (SENTENCE_STARTER_COMMON.has(foldAccents(words[0].toLowerCase())) ||
            SENTENCE_STARTER_SUFFIX_RE.test(words[0]))))
    ) {
      words = words.slice(1);
      seq.shift();
    }
    if (!words.length) continue;
    if (words.length === 1 && seq[0].sentenceStart) continue;
    if (words.length === 1 && DEMONYMS.has(foldAccents(words[0].toLowerCase()))) continue;
    // Roman numerals of centuries and monarchs (siglo XIX, Felipe II) are no names
    words = words.filter((w) => !/^[IVXLCDM]+$/.test(w));
    if (!words.length) continue;
    const significant = words.filter(
      (w) => w.length >= 3 && /[A-Za-zÀ-ÿ]/.test(w) && !CAPITALIZED_COMMON.has(foldAccents(w.toLowerCase())) && !NAME_CONNECTORS.has(w.toLowerCase())
    );
    if (!significant.length) continue;
    out.push({ text: words.join(' '), words: significant, offset: seq[0].start });
  }
  return out;
}

function trigrams(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i + 2 < words.length; i++) out.push(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return out;
}

/**
 * Extracts real quoted spans («…», “…”, and straight "…") without ever crossing a closing straight quote
 * with the opening straight quote of a later phrase. Scanning paragraph by paragraph pairs every straight
 * quote from length 1 upward so short quoted labels ("spinsters", "alias Bonn,") are consumed as pairs
 * instead of leaving their closing quote to match normal prose before the next quote.
 */
function extractQuotedSpans(text: string): Array<{ text: string; offset: number }> {
  const spans: Array<{ text: string; offset: number }> = [];
  const dirRe = /«([^»\n]{1,600})»|“([^”\n]{1,600})”/g;
  let dm: RegExpExecArray | null;
  while ((dm = dirRe.exec(text))) {
    const inner = dm[1] ?? dm[2] ?? '';
    if (inner) spans.push({ text: inner, offset: dm.index });
  }
  let cursor = 0;
  for (const para of text.split('\n')) {
    const quotePositions: number[] = [];
    for (let i = 0; i < para.length; i++) {
      if (para[i] === '"') quotePositions.push(i);
    }
    for (let k = 0; k + 1 < quotePositions.length; k += 2) {
      const start = quotePositions[k];
      const end = quotePositions[k + 1];
      const inner = para.slice(start + 1, end);
      if (inner.length >= 1 && inner.length <= 600) {
        spans.push({ text: inner, offset: cursor + start });
      }
    }
    cursor += para.length + 1;
  }
  spans.sort((a, b) => a.offset - b.offset);
  return spans;
}

/** The phrases a Step 4 item puts in quotes (what the design said that the research does not back). */
function quotedPhrases(item: string): string[] {
  // The item opens with the phrase it flags; later quotes are the advised wording, never an error
  const m = item.match(/^[^"“«]{0,40}["“«]([^"”»]{8,240})["”»]/);
  return m ? [m[1]] : [];
}

/** The wording the Step 4 check advises inside an item, when it gives one. */
function advisedWording(item: string): string {
  const explicit = item.match(
    /(?:recommended[^"“«:]{0,30}wording|redacci[oó]n recomendada)[^"“«]{0,10}["“«]([^"”»]{6,300})["”»]/i
  );
  if (explicit) return explicit[1];
  // Step 4 also writes: '"flagged phrase" (Acto 1) — attribute clearly: "according to a modern press summary of The Tryals" [48]'
  // or '"leaving zero casualties" (Gancho) — "leaving no recorded casualties"'
  const dashIdx = item.search(/\s[—–]\s|\s->\s|→/);
  if (dashIdx >= 0) {
    const afterQuote = item.slice(dashIdx).match(/["“«]([^"”»]{6,300})["”»]/);
    if (afterQuote) return afterQuote[1];
  }
  return '';
}

interface Stage1CheckLike {
  noSource: string[];
  uncertain: string[];
  repeatedErrors: string[];
}

/**
 * Compares the voiceover script with the research. research = Deep Research (Step 2) + Step 4 check text;
 * check = the parsed Step 4 answer (items without source / uncertain / repeated errors), when there is one.
 */
export function checkScriptAgainstResearch(
  rawScript: string,
  research: string,
  check?: Stage1CheckLike | null
): ScriptFactCheckResult {
  const script = String(rawScript || '').replace(PAUSE_TAG_RE, ' ');
  const researchText = String(research || '');
  const result: ScriptFactCheckResult = {
    issues: [],
    checked: { years: 0, numbers: 0, names: 0, quotes: 0, flagged: 0 },
    researchChars: researchText.trim().length,
  };
  if (!script.trim() || researchText.trim().length < 400) return result;

  const researchPlain = researchText.replace(CITATION_RE, ' ');
  const researchNumbers = extractNumbers(researchPlain);
  const researchValues = new Set<string>();
  for (const n of researchNumbers) researchValues.add(String(Math.round(n.value * 1000) / 1000));
  const researchNumberList = researchNumbers.filter((n) => !n.isYear && !n.isTime).map((n) => n.value);
  const researchWords = wordsOf(researchPlain);
  const researchWordSet = new Set(researchWords);
  const researchTrigrams = new Set(trigrams(researchWords));
  const sameLanguage = guessLanguage(script) === guessLanguage(researchPlain);

  const push = (issue: Omit<ScriptFactIssue, 'id'>) => {
    result.issues.push({ ...issue, id: `${issue.kind}-${issue.offset}-${issue.text.slice(0, 24)}` });
  };

  // Which years / figures the research gives next to the rare words of a script sentence
  const nearbyResearchValues = (sentence: string, wantYear: boolean, exclude: number): string[] => {
    const keys = wordsOf(sentence)
      .filter((w) => w.length >= 5 && !/^\d+$/.test(w) && !CAPITALIZED_COMMON.has(w))
      .sort((a, b) => b.length - a.length)
      .slice(0, 5);
    const counts = new Map<string, number>();
    const lower = foldAccents(researchPlain.toLowerCase());
    for (const k of keys) {
      let idx = lower.indexOf(k);
      let guard = 0;
      while (idx >= 0 && guard++ < 40) {
        const windowText = researchPlain.slice(Math.max(0, idx - 220), idx + 220);
        for (const n of extractNumbers(windowText)) {
          if (n.isTime || n.isYear !== wantYear || n.value === exclude) continue;
          if (!wantYear && n.value < 13 && !n.hasUnit) continue;
          counts.set(n.raw, (counts.get(n.raw) || 0) + 1);
        }
        idx = lower.indexOf(k, idx + k.length);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([raw]) => raw);
  };

  // 1) Years and figures
  for (const n of extractNumbers(script)) {
    if (n.isTime) continue;
    if (!n.isYear && n.value <= 12 && !n.hasUnit) continue;
    if (n.isYear) result.checked.years++;
    else result.checked.numbers++;
    const key = String(Math.round(n.value * 1000) / 1000);
    if (researchValues.has(key)) continue;
    // A rounded figure of the research ("more than 935 tons" for 935.7) is the same datum
    if (!n.isYear && researchNumberList.some((r) => figureRoundsTo(r, n.value))) continue;
    const sentence = sentenceAround(script, n.offset);
    const near = nearbyResearchValues(sentence, n.isYear, n.value);
    const nearText = near.length ? ` Cerca de esas palabras la investigación da: ${near.join(', ')}.` : '';
    const bigFigure = n.isYear || n.hasUnit || n.value >= 100;
    push({
      kind: n.isYear ? 'year' : 'number',
      severity: bigFigure ? 'error' : 'review',
      text: n.raw,
      context: sentence,
      detail: `${n.isYear ? 'Este año' : 'Esta cifra'} no aparece en la investigación.${nearText}`,
      offset: n.offset,
    });
  }

  // 2) Names (only when script and research are in the same language: a translated place name is no error)
  if (sameLanguage) {
    const seen = new Set<string>();
    for (const name of extractNames(script)) {
      const k = name.text.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      result.checked.names++;
      const missing = name.words.filter((w) => {
        const parts = wordsOf(w);
        return parts.length > 0 && parts.some((p) => p.length >= 3 && !/^\d+$/.test(p) && !researchWordSet.has(p));
      });
      // A lone well-known place or word (Berlín, Navidad) is no datum; a full name or institution with its
      // own words missing from the sources is
      const sig = name.words.length;
      if (!missing.length || sig < 2) continue;
      if (sig > 2 && missing.length < Math.ceil(sig / 2)) continue;
      push({
        kind: 'name',
        severity: 'review',
        text: name.text,
        context: sentenceAround(script, name.offset),
        detail: `No aparece en la investigación: ${missing.join(', ')}. Comprueba que el nombre esté bien escrito y que venga de las fuentes.`,
        offset: name.offset,
      });
    }
  }

  // 3) Quotes: a quote must be in the research almost word for word
  if (sameLanguage) {
    for (const q of extractQuotedSpans(script)) {
      const qWords = wordsOf(q.text);
      if (qWords.length < 5) continue;
      result.checked.quotes++;
      const grams = trigrams(qWords);
      if (!grams.length) continue;
      const hit = grams.filter((g) => researchTrigrams.has(g)).length / grams.length;
      if (hit >= 0.7) continue;
      push({
        kind: 'quote',
        severity: hit < 0.35 ? 'error' : 'review',
        text: q.text.length > 160 ? `${q.text.slice(0, 157)}…` : q.text,
        context: sentenceAround(script, q.offset),
        detail:
          hit < 0.35
            ? 'Esta cita no está en la investigación: una cita siempre debe copiarse de las fuentes.'
            : `La cita está cambiada respecto a la investigación (coincide un ${Math.round(hit * 100)} %).`,
        offset: q.offset,
      });
    }
  }

  // 4) What the Step 4 check said has no source / is uncertain / is an error of other videos, used in the script
  if (check) {
    const scriptWords = wordsOf(script);
    const scriptTrigrams = new Set(trigrams(scriptWords));
    const scriptLower = foldAccents(script.toLowerCase());
    const groups: Array<[string[], string, 'error' | 'review']> = [
      [check.noSource || [], 'La comprobación de la Etapa 1 dijo que esto no tiene fuente', 'error'],
      [check.uncertain || [], 'La comprobación de la Etapa 1 dijo que esto es incierto (hay que decirlo con cautela)', 'review'],
      [check.repeatedErrors || [], 'La comprobación de la Etapa 1 dijo que esto es un error de otros videos', 'error'],
    ];
    for (const [items, label, severity] of groups) {
      for (const item of items) {
        for (const phrase of quotedPhrases(item)) {
          const pw = wordsOf(phrase);
          if (pw.length < 3) continue;
          result.checked.flagged++;
          const grams = trigrams(pw);
          const hit = grams.length ? grams.filter((g) => scriptTrigrams.has(g)).length / grams.length : 0;
          if (hit < 0.7) continue;
          const firstGram = grams.find((g) => scriptTrigrams.has(g)) || '';
          const at = firstGram ? Math.max(0, scriptLower.indexOf(firstGram.split(' ')[0])) : 0;
          const advised = advisedWording(item);
          if (advised && scriptLower.includes(foldAccents(advised.toLowerCase()).replace(/\s*\[[^\]]*\]\s*/g, ' ').trim())) continue;
          push({
            kind: 'flagged',
            severity,
            text: phrase,
            context: item.length > 240 ? `${item.slice(0, 237)}…` : item,
            detail: `${label}, y el guion lo usa.${advised ? ` Redacción recomendada: «${advised}».` : ''}`,
            offset: at,
          });
        }
      }
    }
  }

  result.issues.sort((a, b) =>
    a.severity !== b.severity ? (a.severity === 'error' ? -1 : 1) : a.offset - b.offset
  );
  return result;
}
