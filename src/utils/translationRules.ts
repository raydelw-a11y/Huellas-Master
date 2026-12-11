/**
 * Proper names in every translation Gemini is asked for (12/10/2026, the user's rule: «No podemos traducir los
 * nombres propios»). The name itself stays; a generic word around it and a descriptive nickname may be translated.
 * Used by the Viral Clips texts and graphics, the trailers and the other languages (Etapa 11).
 */
export function properNamesRule(langName: string): string {
  return (
    `PROPER NAMES: never translate a proper name. The name of a person, an institution, a camp, a ship, a building, ` +
    `a street or a small place stays exactly as in the original (e.g. "Triscornia", "Frank Menocal"); only countries ` +
    `and big cities with a well-established ${langName} name use it. A generic word that goes with a name may be ` +
    `translated ("Campamento de Triscornia" -> "Triscornia Camp"), and so may a descriptive nickname that is not a ` +
    `name ("la cárcel de rosales" -> "the rose-garden prison").`
  );
}

const EN_ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const EN_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const EN_SCALES: Array<[number, string]> = [
  [1e12, 'trillion'],
  [1e9, 'billion'],
  [1e6, 'million'],
  [1e3, 'thousand'],
];
function englishUnder1000(n: number): string {
  const parts: string[] = [];
  if (n >= 100) {
    parts.push(`${EN_ONES[Math.floor(n / 100)]} hundred`);
    n %= 100;
  }
  if (n >= 20) parts.push(EN_TENS[Math.floor(n / 10)] + (n % 10 ? `-${EN_ONES[n % 10]}` : ''));
  else if (n > 0 || parts.length === 0) parts.push(EN_ONES[n]);
  return parts.join(' ');
}
/** A whole number in English words ("500000" -> "five hundred thousand"). */
export function englishNumberWords(n: number): string {
  if (!Number.isFinite(n) || n < 0 || n >= 1e15) return String(n);
  n = Math.floor(n);
  if (n === 0) return 'zero';
  const out: string[] = [];
  for (const [value, name] of EN_SCALES) {
    if (n >= value) {
      out.push(`${englishUnder1000(Math.floor(n / value))} ${name}`);
      n %= value;
    }
  }
  if (n > 0) out.push(englishUnder1000(n));
  return out.join(' ');
}
const EN_MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
const EN_MONTH_END = new RegExp(`(?:${EN_MONTHS})\\s+$`, 'i');
const EN_MONTH_START = new RegExp(`^(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${EN_MONTHS})\\b`, 'i');
/**
 * English subtitles (12/11/2026, the user's choice): numbers read in words on screen ("500,000" -> "five hundred
 * thousand", "40%" -> "forty percent"); years and dates stay in digits (a 4-digit number from 1000 to 2099, a
 * time like "10:28"), and so do ordinals ("107th") and amounts with a currency sign. Only the text shown changes:
 * the voice already says the number.
 */
export function spellOutEnglishNumbers(text: string): string {
  return String(text || '').replace(
    /(^|[^\w$£€.,:\/-])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?![\w:\/]|[.,]\d)(\s*(?:%|percent\b|°\s*[FC]\b|°))?/g,
    (whole, pre: string, intPart: string, dec: string | undefined, unit: string | undefined, offset: number, all: string) => {
      const plain = intPart.replace(/,/g, '');
      if (!dec && !intPart.includes(',') && /^(1\d{3}|20\d{2})$/.test(plain)) return whole;
      // a day of a date ("September 11", "11 September") stays in digits
      const before = all.slice(Math.max(0, offset - 12), offset + pre.length);
      const after = all.slice(offset + whole.length, offset + whole.length + 12);
      if (!dec && Number(plain) >= 1 && Number(plain) <= 31 && (EN_MONTH_END.test(before) || EN_MONTH_START.test(after))) return whole;
      const n = Number(plain);
      if (!Number.isFinite(n)) return whole;
      let words = englishNumberWords(n);
      if (dec) words += ` point ${dec.split('').map((d) => EN_ONES[Number(d)]).join(' ')}`;
      const u = String(unit || '').trim();
      const unitWords = !u ? '' : /^%|percent/i.test(u) ? ' percent' : /F$/i.test(u) ? ' degrees Fahrenheit' : /C$/i.test(u) ? ' degrees Celsius' : ' degrees';
      return `${pre}${words}${unitWords}`;
    }
  );
}
