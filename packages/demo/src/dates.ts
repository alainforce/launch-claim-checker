// Date mapping for the demo loader.
// The fixtures are written around a 3.0 release on 2026-12-08. Judges load the demo weeks later, so
// every fixture date is shifted by ONE offset: the loaded 3.0 release date is load day + 14 days
// (moved to the following Monday if that is a weekend), and every other date keeps its distance to it.
// Each date keeps its original format. Anything date-like that we don't recognise fails loudly,
// so a fixture edit can never leave a stale date in the loaded demo.

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const WEEKDAY_ABBR = ['Mon', 'Tue', 'Tues', 'Wed', 'Thu', 'Thur', 'Thurs', 'Fri', 'Sat', 'Sun'];
const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'Jun', 'Jul', 'Aug', 'Sep', 'Sept', 'Oct', 'Nov', 'Dec'];

const DAY_MS = 86_400_000;

export class DateMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DateMappingError';
  }
}

/** 'YYYY-MM-DD' -> days since 1970-01-01 (UTC). Throws on anything that is not a real calendar day. */
export function isoToDays(iso: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new DateMappingError(`Not an ISO date (YYYY-MM-DD): "${iso}"`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) {
    throw new DateMappingError(`Not a real calendar date: "${iso}"`);
  }
  return ms / DAY_MS;
}

export function daysToIso(days: number): string {
  return new Date(days * DAY_MS).toISOString().slice(0, 10);
}

/** The UTC calendar day of an instant, as 'YYYY-MM-DD'. */
export function utcDay(instant: Date): string {
  return instant.toISOString().slice(0, 10);
}

/** Load day + 14 days; a Saturday or Sunday moves to the following Monday. */
export function releaseDateFor(loadDay: string): string {
  const days = isoToDays(loadDay) + 14;
  const weekday = new Date(days * DAY_MS).getUTCDay(); // 0 = Sunday, 6 = Saturday
  const shift = weekday === 6 ? 2 : weekday === 0 ? 1 : 0;
  return daysToIso(days + shift);
}

export interface DateShift {
  /** The 3.0 release date in the fixtures. */
  fixtureReleaseDate: string;
  /** The 3.0 release date on the live site. */
  releaseDate: string;
  /** releaseDate - fixtureReleaseDate, in days. Applied to every fixture date. */
  offsetDays: number;
}

export function dateShiftFor(fixtureReleaseDate: string, releaseDate: string): DateShift {
  return { fixtureReleaseDate, releaseDate, offsetDays: isoToDays(releaseDate) - isoToDays(fixtureReleaseDate) };
}

export function shiftIsoDate(iso: string, shift: DateShift): string {
  return daysToIso(isoToDays(iso) + shift.offsetDays);
}

// --- Dates inside free text --------------------------------------------------------------------------

const ISO_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
const MONTH_DAY_RE = new RegExp(`\\b(${MONTHS.join('|')}) (\\d{1,2})(?:, (\\d{4}))?\\b`, 'g');
const WEEKDAY_WORD = `(?:${[...WEEKDAYS, ...WEEKDAY_ABBR].join('|')})\\b`;
const WEEKDAY_BEFORE_RE = new RegExp(`\\b${WEEKDAY_WORD}[\\s,.(]*(?:the\\s+)?$`);
const WEEKDAY_AFTER_RE = new RegExp(`^[\\s,(]*${WEEKDAY_WORD}`);

/** Date-like text we do NOT know how to shift. Checked after the recognised dates are masked out. */
const SUSPICIOUS: { what: string; re: RegExp }[] = [
  { what: 'month name', re: new RegExp(`\\b(?:${MONTHS.join('|')})\\b`, 'g') },
  { what: 'month abbreviation', re: new RegExp(`\\b(?:${MONTH_ABBR.join('|')})\\b\\.?`, 'g') },
  { what: 'numeric date', re: /\b\d{1,4}[/.]\d{1,2}[/.]\d{1,4}\b/g },
  { what: 'year', re: /\b(?:19|20)\d{2}\b/g },
  { what: 'quarter', re: /\bQ[1-4]\b/g },
  { what: 'ordinal day', re: /\b\d{1,2}(?:st|nd|rd|th)\b/g },
];

export interface TextDateChange {
  from: string;
  to: string;
}

/**
 * Shift every recognised date in `text` by the offset, keeping its format:
 * - ISO 'YYYY-MM-DD' stays ISO;
 * - 'Month D' stays 'Month D' (no year added); 'Month D, YYYY' keeps its year.
 * A 'Month D' without a year is read in the year that puts it closest to the fixture release date.
 * Throws if a weekday name sits next to a date (the shift would make it wrong), or if any other
 * date-like text remains that we don't recognise.
 */
export function shiftDatesInText(text: string, shift: DateShift, where = 'text'): { text: string; changes: TextDateChange[] } {
  const changes: TextDateChange[] = [];
  const context = (index: number, length: number) => `"${text.slice(Math.max(0, index - 30), index + length + 30).replace(/\n/g, ' ')}"`;

  const checkWeekday = (index: number, length: number) => {
    const before = text.slice(Math.max(0, index - 20), index);
    const after = text.slice(index + length, index + length + 20);
    if (WEEKDAY_BEFORE_RE.test(before) || WEEKDAY_AFTER_RE.test(after)) {
      throw new DateMappingError(`${where}: weekday name next to a date, which shifting would make wrong: ${context(index, length)}`);
    }
  };

  // One pass over both recognised patterns, in document order, so offsets stay valid.
  type Hit = { index: number; length: number; replacement: string };
  const hits: Hit[] = [];
  for (const m of text.matchAll(ISO_RE)) {
    checkWeekday(m.index!, m[0].length);
    hits.push({ index: m.index!, length: m[0].length, replacement: shiftIsoDate(m[0], shift) });
  }
  for (const m of text.matchAll(MONTH_DAY_RE)) {
    checkWeekday(m.index!, m[0].length);
    const month = MONTHS.indexOf(m[1]);
    const day = Number(m[2]);
    const year = m[3] ? Number(m[3]) : nearestYear(month, day, shift.fixtureReleaseDate);
    const iso = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const shifted = new Date(isoToDays(shiftIsoDate(iso, shift)) * DAY_MS);
    const out = `${MONTHS[shifted.getUTCMonth()]} ${shifted.getUTCDate()}${m[3] ? `, ${shifted.getUTCFullYear()}` : ''}`;
    hits.push({ index: m.index!, length: m[0].length, replacement: out });
  }
  hits.sort((a, b) => a.index - b.index);

  let out = '';
  let masked = '';
  let cursor = 0;
  for (const h of hits) {
    if (h.index < cursor) throw new DateMappingError(`${where}: overlapping dates at ${context(h.index, h.length)}`);
    out += text.slice(cursor, h.index) + h.replacement;
    masked += text.slice(cursor, h.index) + ' '.repeat(h.length);
    changes.push({ from: text.slice(h.index, h.index + h.length), to: h.replacement });
    cursor = h.index + h.length;
  }
  out += text.slice(cursor);
  masked += text.slice(cursor);

  for (const { what, re } of SUSPICIOUS) {
    for (const m of masked.matchAll(re)) {
      throw new DateMappingError(`${where}: unrecognised date-like text (${what}) ${context(m.index!, m[0].length)}`);
    }
  }
  return { text: out, changes };
}

/** The year in which month/day lies closest to the reference date. */
function nearestYear(month: number, day: number, referenceIso: string): number {
  const ref = isoToDays(referenceIso);
  const refYear = new Date(ref * DAY_MS).getUTCFullYear();
  let best = refYear;
  let bestDistance = Infinity;
  for (const y of [refYear - 1, refYear, refYear + 1]) {
    const iso = `${y}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const distance = Math.abs(isoToDays(iso) - ref);
    if (distance < bestDistance) [best, bestDistance] = [y, distance];
  }
  return best;
}
