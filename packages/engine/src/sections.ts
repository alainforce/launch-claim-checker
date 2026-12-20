// Split a page into the parts that extraction reads one call at a time (Week 3 step 4).
// Why: one extraction call for a whole page bills ~1.7 output tokens per page character (hidden
// reasoning counts as output), so a long page would hit the output cap and truncate. Each part is a
// heading section, small enough to fit; a claim's quote never crosses a part boundary, so every claim
// offset maps back to the full page by adding the part's start.
//
// Pure and deterministic (the parts decide the prompts, and recordings are keyed on the prompts).

import { splitSentences } from './sentences';
import { EngineError } from './types';

/** Largest part sent to one extraction call. The 1.6k-character demo draft billed ~2.7k output tokens in
 *  one call, so 2,500 characters is ~4.2k: under EXTRACT_MAX_TOKENS (6,000) with room to spare. */
export const SECTION_MAX_CHARS = 2500;
/** Most parts (= extraction calls) per page. Pages with more heading sections have adjacent small
 *  sections combined (up to SECTION_MAX_CHARS) until they fit; a 40k-character page always fits. */
export const MAX_SECTIONS = 40;

export interface PageSection {
  /** 0-based, in page order. */
  index: number;
  start: number;
  /** Exclusive. text === page.slice(start, end), trimmed of surrounding whitespace. */
  end: number;
  text: string;
  /** Headings this part sits under, outermost first, without "#" (its own heading included). */
  headings: string[];
  /** Set when one heading section was too long and was split: this is part `n` of `of`. */
  part?: { n: number; of: number };
}

interface Span {
  start: number;
  end: number;
}

const HEADING_LINE = /^[ \t]*(#{1,6})[ \t]+(.*?)[ \t\r]*$/;

export function splitSections(page: string, maxChars = SECTION_MAX_CHARS, maxSections = MAX_SECTIONS): PageSection[] {
  const parts: Omit<PageSection, 'index'>[] = [];
  for (const raw of headingSections(page)) {
    let units = unitsOf(page, raw, maxChars);
    if (!units.some((u) => !HEADING_LINE.test(page.slice(u.start, u.end)))) continue; // headings only: nothing to extract
    // A heading always travels with the text after it (never a part of its own).
    if (HEADING_LINE.test(page.slice(units[0].start, units[0].end))) units = [{ start: units[0].start, end: units[1].end }, ...units.slice(2)];
    const packed = pack(units, maxChars);
    packed.forEach((p, i) =>
      parts.push({ start: p.start, end: p.end, text: page.slice(p.start, p.end), headings: raw.headings, ...(packed.length > 1 ? { part: { n: i + 1, of: packed.length } } : {}) }),
    );
  }

  let result = parts;
  if (result.length > maxSections) result = combineAdjacent(page, result, maxChars);
  if (result.length > maxSections) {
    throw new EngineError(`Page has ${result.length} sections after combining small ones; the limit is ${maxSections}.`, 'page-too-large');
  }
  return result.map((p, index) => ({ index, ...p }));
}

/** One span per heading (from the heading line to the next heading), plus the text before the first heading. */
function headingSections(page: string): (Span & { headings: string[] })[] {
  const out: (Span & { headings: string[] })[] = [];
  let stack: { level: number; text: string }[] = [];
  let current = { start: 0, end: 0, headings: [] as string[] };
  for (let lineStart = 0; lineStart <= page.length; ) {
    let lineEnd = page.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = page.length;
    const m = HEADING_LINE.exec(page.slice(lineStart, lineEnd));
    if (m) {
      out.push({ ...current, end: lineStart });
      const level = m[1].length;
      stack = [...stack.filter((h) => h.level < level), { level, text: m[2] }];
      current = { start: lineStart, end: 0, headings: stack.map((h) => h.text) };
    }
    lineStart = lineEnd + 1;
  }
  out.push({ ...current, end: page.length });
  return out;
}

/** The pieces a section may be cut between: paragraphs, and the sentences of a paragraph that alone
 *  exceeds maxChars. Never anything smaller: a sentence longer than maxChars stays whole. Trimmed. */
function unitsOf(page: string, section: Span, maxChars: number): Span[] {
  const units: Span[] = [];
  const paragraphs = /\n[ \t\r]*\n/g;
  let from = section.start;
  const body = page.slice(section.start, section.end);
  const add = (start: number, end: number) => {
    const t = trim(page, start, end);
    if (!t) return;
    if (t.end - t.start <= maxChars) return void units.push(t);
    for (const s of splitSentences(page.slice(t.start, t.end))) units.push({ start: t.start + s.start, end: t.start + s.end });
  };
  for (const m of body.matchAll(paragraphs)) {
    add(from, section.start + m.index!);
    from = section.start + m.index! + m[0].length;
  }
  add(from, section.end);
  return units;
}

/** Consecutive units, greedily packed into spans of at most maxChars (a single unit may exceed it). */
function pack(units: Span[], maxChars: number): Span[] {
  const out: Span[] = [];
  let cur: Span | undefined;
  for (const u of units) {
    if (cur && u.end - cur.start > maxChars) {
      out.push(cur);
      cur = undefined;
    }
    cur = cur ? { start: cur.start, end: u.end } : { ...u };
  }
  if (cur) out.push(cur);
  return out;
}

/** Fallback for pages with very many small sections: combine neighbours up to maxChars. The combined
 *  part keeps only the headings all its members share (its own headings are inside its text). */
function combineAdjacent(page: string, parts: Omit<PageSection, 'index'>[], maxChars: number): Omit<PageSection, 'index'>[] {
  const out: Omit<PageSection, 'index'>[] = [];
  for (const p of parts) {
    const last = out[out.length - 1];
    if (last && p.end - last.start <= maxChars) {
      out[out.length - 1] = { start: last.start, end: p.end, text: page.slice(last.start, p.end), headings: commonPrefix(last.headings, p.headings) };
    } else {
      out.push({ start: p.start, end: p.end, text: p.text, headings: p.headings });
    }
  }
  return out;
}

function commonPrefix(a: string[], b: string[]): string[] {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return a.slice(0, n);
}

function trim(page: string, start: number, end: number): Span | undefined {
  while (start < end && /\s/.test(page[start])) start++;
  while (end > start && /\s/.test(page[end - 1])) end--;
  return end > start ? { start, end } : undefined;
}
