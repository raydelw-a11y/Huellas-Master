/**
 * When things happen in a «Línea del tiempo» trailer (12/23/2026). A date line used to carry only a year; a story
 * told in days or hours (the Titanic, Krakatoa, the 2004 tsunami) now writes its dates more finely, in the same
 * field: "1912" (a year), "1912-04" (a month), "1912-04-14" (a day) or "1912-04-14 23:40" (a time). They can be
 * mixed: 1909 → 1912-04-10 → 1912-04-14 23:40 → 1912-04-15 02:20.
 *
 * Dates and times are the place's own, written as text: they are never turned into a Date (no time zone, no
 * summer time), so "1912-04-14 23:40" stays that day and that minute on any Mac. Everything is worked out with
 * whole numbers: the days of the proleptic Gregorian calendar and the minutes of the day.
 *
 * Shared by the server (the montage) and the page (the script's checks).
 */

export type TrailerTimePrecision = 'year' | 'month' | 'day' | 'minute';

export interface TrailerTimePoint {
  precision: TrailerTimePrecision;
  /** Negative before Christ */
  year: number;
  /** 1–12 (1 when only the year is given) */
  month: number;
  /** 1–31 (1 when only the year or the month is given) */
  day: number;
  /** Minutes since midnight (0 unless a time is given) */
  minute: number;
}

export type TrailerTimeParse = { point: TrailerTimePoint } | { error: string } | null;

const RANK: Record<TrailerTimePrecision, number> = { year: 0, month: 1, day: 2, minute: 3 };
export const TRAILER_MONTHS_ES = ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC'];
export const TRAILER_MONTHS_EN = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const MONTH_NAMES_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
export function trailerDaysInMonth(year: number, month: number): number {
  return [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] || 0;
}

/** Days from 1970-01-01 in the proleptic Gregorian calendar (H. Hinnant's days_from_civil): whole numbers only. */
function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const mp = (m + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** The other way round. */
function civilFromDays(z: number): { year: number; month: number; day: number } {
  const zz = z + 719468;
  const era = Math.floor(zz / 146097);
  const doe = zz - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: yoe + era * 400 + (month <= 2 ? 1 : 0), month, day };
}

const HELP = 'escribe el año (1912), el mes (1912-04), el día (1912-04-14) o la hora (1912-04-14 23:40)';

/**
 * Reads a date line's value. null: empty, or a word that is not a date («HOY»); { error }: it looks like a date
 * but is not a real one («1912-13», «1912-02-30», «1912-04-14 25:00»), or it is not written in any of the forms.
 */
export function parseTrailerTime(value: unknown): TrailerTimeParse {
  const s = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return null;
  // A year, as it always was: "1521", "-480", "480 a. C.", "79 d. C."
  const y = s.match(/^(-)?\s*(\d{1,4})(?:\s*(a\.?\s*(?:de\s*)?c\.?|d\.?\s*(?:de\s*)?c\.?))?$/i);
  if (y) {
    const n = Number(y[2]);
    const year = y[1] || /^a/i.test(y[3] || '') ? -n : n;
    return { point: { precision: 'year', year, month: 1, day: 1, minute: 0 } };
  }
  if (/^(hoy|today)$/i.test(s)) return null;
  const m = s.match(/^(\d{3,4})-(\d{1,2})(?:-(\d{1,2})(?:[ T]+(\d{1,2})[:.h](\d{2}))?)?$/i);
  if (!m) {
    // Something that tries to be a date or a time but is not written as one
    if (/\d/.test(s) && /[-:/.]/.test(s)) return { error: `«${s}»: ${HELP}.` };
    return null;
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return { error: `«${s}»: el mes va del 01 al 12.` };
  if (m[3] === undefined) return { point: { precision: 'month', year, month, day: 1, minute: 0 } };
  const day = Number(m[3]);
  const dim = trailerDaysInMonth(year, month);
  if (day < 1 || day > dim) return { error: `«${s}»: ${MONTH_NAMES_ES[month - 1]} de ${year} tiene ${dim} días.` };
  if (m[4] === undefined) return { point: { precision: 'day', year, month, day, minute: 0 } };
  const h = Number(m[4]);
  const min = Number(m[5]);
  if (h > 23 || min > 59) return { error: `«${s}»: la hora va de 00:00 a 23:59.` };
  return { point: { precision: 'minute', year, month, day, minute: h * 60 + min } };
}

/** The point, or null when the value is empty, a word («HOY») or wrong. */
export function trailerTimePoint(value: unknown): TrailerTimePoint | null {
  const p = parseTrailerTime(value);
  return p && 'point' in p ? p.point : null;
}

/** Minutes since 1970-01-01 at the point's start (a year starts on 1 January at 00:00): to compare two points. */
export function trailerTimeKey(p: TrailerTimePoint): number {
  return daysFromCivil(p.year, p.month, p.day) * 1440 + p.minute;
}

/** The finer of two precisions. */
export function finerTrailerPrecision(a: TrailerTimePrecision, b: TrailerTimePrecision): TrailerTimePrecision {
  return RANK[a] >= RANK[b] ? a : b;
}

/** Whether every date in the list is a plain year (the classic «Línea del tiempo», laid out as it always was). */
export function trailerTimesAreYears(values: unknown[]): boolean {
  return values.every((v) => {
    const p = trailerTimePoint(v);
    return !p || p.precision === 'year';
  });
}

/** The point as a whole number in a unit (years, months, days or minutes), for the running counter. */
export function trailerTimeIndex(p: TrailerTimePoint, unit: TrailerTimePrecision): number {
  if (unit === 'year') return p.year;
  if (unit === 'month') return p.year * 12 + (p.month - 1);
  const days = daysFromCivil(p.year, p.month, p.day);
  return unit === 'day' ? days : days * 1440 + p.minute;
}

/** The other way round. */
export function trailerTimeFromIndex(index: number, unit: TrailerTimePrecision): TrailerTimePoint {
  if (unit === 'year') return { precision: 'year', year: index, month: 1, day: 1, minute: 0 };
  if (unit === 'month') {
    const year = Math.floor(index / 12);
    return { precision: 'month', year, month: index - year * 12 + 1, day: 1, minute: 0 };
  }
  const days = unit === 'day' ? index : Math.floor(index / 1440);
  const { year, month, day } = civilFromDays(days);
  return { precision: unit, year, month, day, minute: unit === 'day' ? 0 : index - days * 1440 };
}

/** How far back the running counter starts, at most, in each unit (twenty years, as the classic one). */
export const TRAILER_COUNTER_BACK: Record<TrailerTimePrecision, number> = { year: 20, month: 12, day: 10, minute: 120 };

const pad2 = (n: number) => String(n).padStart(2, '0');

export type TrailerTimeLang = 'es' | 'en';

/**
 * A point as it is written on screen. `withYear`: a day also says its year; `withDay`: a time also says its day.
 * Spanish: «1912», «480 A. C.», «ABR 1912», «14 ABR», «14 ABR 1912», «23:40», «14 ABR · 23:40».
 * English: «1912», «480 BC», «APR 1912», «APR 14», «APR 14, 1912», «11:40 PM», «APR 14 · 11:40 PM».
 */
export function formatTrailerTime(p: TrailerTimePoint, lang: TrailerTimeLang, opts: { withYear?: boolean; withDay?: boolean } = {}): string {
  const en = lang === 'en';
  const yearText = p.year < 0 ? `${-p.year} ${en ? 'BC' : 'A. C.'}` : String(p.year);
  if (p.precision === 'year') return yearText;
  const mon = (en ? TRAILER_MONTHS_EN : TRAILER_MONTHS_ES)[p.month - 1];
  if (p.precision === 'month') return `${mon} ${yearText}`;
  const dayText = en ? `${mon} ${p.day}${opts.withYear ? `, ${yearText}` : ''}` : `${p.day} ${mon}${opts.withYear ? ` ${yearText}` : ''}`;
  if (p.precision === 'day') return dayText;
  const h = Math.floor(p.minute / 60);
  const mm = p.minute % 60;
  const time = en ? `${h % 12 === 0 ? 12 : h % 12}:${pad2(mm)} ${h < 12 ? 'AM' : 'PM'}` : `${pad2(h)}:${pad2(mm)}`;
  return opts.withDay ? `${en ? `${mon} ${p.day}` : `${p.day} ${mon}`} · ${time}` : time;
}

/**
 * The labels of a list of dates shown one after the other: a day says its year when the year changes (or it is
 * the first one); a time says its day when the day changes (crossing midnight) or it is the first one. A value
 * that is not a date (or is wrong) is written as it is, in capitals («HOY» → «TODAY» in English).
 */
export function trailerTimeLabels(values: unknown[], lang: TrailerTimeLang): string[] {
  let prev: TrailerTimePoint | null = null;
  return values.map((v) => {
    const p = trailerTimePoint(v);
    if (!p) {
      const raw = String(v ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleUpperCase('es-ES')
        .slice(0, 16);
      return lang === 'en' && raw === 'HOY' ? 'TODAY' : raw;
    }
    const withYear = !prev || prev.year !== p.year;
    const withDay = !prev || RANK[prev.precision] < RANK.day || prev.year !== p.year || prev.month !== p.month || prev.day !== p.day;
    prev = p;
    return formatTrailerTime(p, lang, { withYear, withDay });
  });
}

/**
 * Checks a «Línea del tiempo» script's dates: each one a real date, each one later than the one before. Returns
 * the first problem in Spanish (for the page's warning), or '' when they are fine. `values` are the dates and
 * the climax, in order.
 */
export function trailerTimesProblem(values: unknown[]): string {
  let prev: TrailerTimePoint | null = null;
  for (let i = 0; i < values.length; i++) {
    const r = parseTrailerTime(values[i]);
    if (!r) return `La fecha ${i + 1} está vacía o no es una fecha: ${HELP}.`;
    if ('error' in r) return `Fecha ${i + 1}: ${r.error}`;
    const p = r.point;
    if (prev && trailerTimeKey(p) <= trailerTimeKey(prev)) return `La fecha ${i + 1} no es posterior a la anterior.`;
    prev = p;
  }
  return '';
}

// ---------------------------------------------------------------------------------------------------
// The moments the narration names (to know whether a documentary can tell its story by its dates)
// ---------------------------------------------------------------------------------------------------

const UNITS: Record<string, number> = {
  un: 1, una: 1, uno: 1, primero: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
  once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19,
  veinte: 20, veintiuno: 21, veintiun: 21, veintiuna: 21, veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25,
  veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29, treinta: 30, cuarenta: 40, cincuenta: 50, cero: 0,
};
const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

/** A number written in digits or in Spanish words up to 59 («veintiséis», «treinta y uno», «cincuenta y cinco»). */
function spanishNumber(words: string): number | null {
  const w = fold(words).trim();
  if (/^\d{1,2}$/.test(w)) return Number(w);
  const parts = w.split(/\s+y\s+/);
  if (parts.length === 1) return UNITS[w] ?? null;
  if (parts.length === 2 && (UNITS[parts[0]] ?? 0) >= 30 && (UNITS[parts[1]] ?? 0) >= 1 && UNITS[parts[1]] <= 9) return UNITS[parts[0]] + UNITS[parts[1]];
  return null;
}

const NUM_WORD = '(?:\\d{1,2}|[a-záéíóúñ]+(?:\\s+y\\s+[a-záéíóúñ]+)?)';
const MONTHS_RE = MONTH_NAMES_ES.join('|') + '|setiembre';

/**
 * The days («el veintiséis de agosto», «14 de abril») and the clock times («a la una de la tarde», «las nueve y
 * cincuenta y cinco de la mañana», «a las diez cero dos», «23:40») a narration names, each once, as «26/8» and
 * «13:00». Times without «de la mañana / tarde / noche / madrugada» are taken as they are written.
 *
 * (12/28/2026) Also the months («en agosto de 1883», as «8/1883», or «8» when no year follows) and the stretches told in
 * words that move the story on («tres semanas después», «al cabo de dos meses», «a los cuatro días»), as they are said.
 */
export function trailerVoiceMoments(text: string): { days: string[]; times: string[]; months: string[]; spans: string[] } {
  // Without the montage's own marks: «(00:08 - 00:16 Sin Voz Narrativa …)» and «[pausa: …]» are not moments of the story
  const t = String(text || '')
    .replace(/\([^)]*sin\s+voz[^)]*\)/gi, ' ')
    .replace(/\[pausa:[^\]]*\]/gi, ' ');
  const days = new Set<string>();
  const times = new Set<string>();
  const months = new Set<string>();
  const spans = new Set<string>();
  const dayRe = new RegExp(`\\b(${NUM_WORD})\\s+de\\s+(${MONTHS_RE})\\b`, 'gi');
  for (const m of t.matchAll(dayRe)) {
    const d = spanishNumber(m[1]);
    const monthName = fold(m[2]) === 'setiembre' ? 'septiembre' : fold(m[2]);
    const month = MONTH_NAMES_ES.indexOf(monthName) + 1;
    if (d && d >= 1 && d <= 31 && month) days.add(`${d}/${month}`);
  }
  for (const m of t.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g)) times.add(`${Number(m[1])}:${m[2]}`);
  const clockRe = new RegExp(
    `\\b(?:a\\s+)?la(?:s)?\\s+(\\d{1,2}|[a-záéíóúñ]+)(?:\\s+(?:y\\s+(${NUM_WORD}|cuarto|media)|(cero\\s+[a-záéíóúñ]+)))?(?:\\s+de\\s+la\\s+(mañana|manana|tarde|noche|madrugada))?`,
    'gi'
  );
  for (const m of t.matchAll(clockRe)) {
    // «la una», «las nueve»: only from one to twelve; «a las tres» alone counts only with the part of the day
    let h = spanishNumber(m[1]);
    if (h === null || h < 1 || h > 12) continue;
    const part = fold(m[4] || '');
    let mm = 0;
    if (m[2]) mm = /^cuarto$/i.test(m[2]) ? 15 : /^media$/i.test(m[2]) ? 30 : spanishNumber(m[2]) ?? -1;
    else if (m[3]) mm = spanishNumber(String(m[3]).replace(/^cero\s+/i, '')) ?? -1;
    if (mm < 0 || mm > 59) continue;
    if (!part && !m[2] && !m[3]) continue;
    if ((part === 'tarde' || part === 'noche') && h < 12) h += 12;
    // «las doce de la noche» / «de la madrugada»: midnight
    if ((part === 'noche' || part === 'madrugada') && h === 12) h = 0;
    times.add(`${h % 24}:${pad2(mm)}`);
  }
  // A month that is not part of a day already counted
  const monthRe = new RegExp(`(${NUM_WORD}\\s+de\\s+)?\\b(${MONTHS_RE})\\b(?:\\s+(?:de|del)\\s+(?:año\\s+)?(\\d{3,4})\\b)?`, 'gi');
  for (const m of t.matchAll(monthRe)) {
    const day = m[1] ? spanishNumber(m[1].replace(/\s+de\s+$/i, '')) : null;
    if (day && day >= 1 && day <= 31) continue;
    const name = fold(m[2]) === 'setiembre' ? 'septiembre' : fold(m[2]);
    const month = MONTH_NAMES_ES.indexOf(name) + 1;
    if (month) months.add(m[3] ? `${month}/${Number(m[3])}` : String(month));
  }
  // («8» and «8/1883» are the same month when the story only names it once with its year)
  for (const m of [...months]) if (!m.includes('/') && [...months].some((o) => o.startsWith(`${m}/`))) months.delete(m);
  // (only with their number: no date can be worked out from «pocos días después»)
  const N = `(${NUM_WORD})`;
  const UNIT = '(minutos?|horas?|d[ií]as?|semanas?|mes(?:es)?)';
  const spanRe = new RegExp(`\\b${N}\\s+${UNIT}\\s+(?:despu[eé]s|m[aá]s\\s+tarde)\\b|\\b(?:al\\s+cabo\\s+de|tras|a\\s+l[oa]s)\\s+${N}\\s+${UNIT}\\b`, 'gi');
  for (const m of t.matchAll(spanRe)) {
    // «y tres semanas»: the number is its last word
    const said = m[1] || m[3];
    const amount = spanishNumber(said) ?? spanishNumber(said.split(/\s+/).slice(-1)[0]);
    if (!amount) continue;
    spans.add(fold(`${amount} ${m[2] || m[4]}`));
  }
  return { days: [...days], times: [...times], months: [...months], spans: [...spans] };
}
