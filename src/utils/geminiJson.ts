// The JSON inside an answer of Gemini web, wherever it is (12/25/2026).
//
// Gemini web shows a JSON answer in a viewer of its own: what reaches us is the tree it draws (keys without quotes, items
// numbered) and then the JSON itself, twice. A reader that cuts from the first brace to the last one takes the three pieces
// together and can read nothing, although the answer is right.

/** Letters read, in all, looking for the JSON: a text full of braces that never close is given up in a moment. */
const MOST_STEPS = 8_000_000;

/** A value at `from` that opens and closes ({…} or […]), or '' when it never closes. Braces inside a text do not count. */
function balancedAt(text: string, from: number): string {
  let depth = 0;
  let inText = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inText) {
      if (c === '\\') i++;
      else if (c === '"') inText = false;
    } else if (c === '"') inText = true;
    else if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && --depth === 0) return text.slice(from, i + 1);
  }
  return '';
}

/** The ways the same piece is tried: as it came, without the comma sometimes left behind the last item, and with straight quotes. */
function readings(piece: string): string[] {
  const noComma = (s: string) => s.replace(/,(?=\s*[\]}])/g, '');
  const straight = piece.replace(/[“”]/g, '"');
  return [...new Set([piece, noComma(piece), straight, noComma(straight)])];
}

/**
 * The first JSON value of the answer that `wanted` accepts, or null. It tries the whole answer from its first brace to its
 * last (one JSON with a sentence or ```json around it) and then each value that opens and closes, in order. `wanted` has to
 * look at what makes the answer the one that was asked for: without it a piece of a cut answer would pass for the whole.
 */
export function jsonInAnswer(answer: string, wanted: (value: any) => boolean): any | null {
  const text = String(answer || '');
  const read = (piece: string): any => {
    for (const s of piece ? readings(piece) : []) {
      try {
        const value = JSON.parse(s);
        if (value && typeof value === 'object' && wanted(value)) return value;
      } catch {}
    }
    return null;
  };
  for (const [open, close] of ['{}', '[]']) {
    const a = text.indexOf(open);
    const b = text.lastIndexOf(close);
    const whole = a >= 0 && b > a ? read(text.slice(a, b + 1)) : null;
    if (whole) return whole;
  }
  let steps = MOST_STEPS;
  // (what follows the brace tells the JSON from the tree, where no key has quotes and the items go as «0: {»)
  for (const m of text.matchAll(/\{(?=\s*["}])|\[(?=\s*["{[\]\d-])(?!\s*\d+\s*:)/g)) {
    const piece = balancedAt(text, m.index ?? 0);
    const value = read(piece);
    if (value) return value;
    steps -= piece ? piece.length : text.length - (m.index ?? 0);
    if (steps < 0) break;
  }
  return null;
}
