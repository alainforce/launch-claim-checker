// Sentence-level view of a checked page. A reader sees sentences, not atomic claims: one wrong sentence
// that extraction split into two Contradicted claims is ONE mistake (one red highlight), not two.
// The eval used the hand-labelled sentences of expected.json; the product has no labels, so this file
// also splits the page text into sentences itself.

import type { Verdict } from './types';

export type SentenceVerdict = 'OK' | 'has-mistake' | 'unverified' | 'error';

/**
 * Roll-up rule (same as the ground truth): any Contradicted -> has-mistake; else any Error ->
 * error; else any Unverified -> unverified; else OK (Supported and Skipped opinions).
 */
export function sentenceVerdict(verdicts: Verdict[]): SentenceVerdict {
  if (verdicts.includes('Contradicted')) return 'has-mistake';
  if (verdicts.includes('Error')) return 'error';
  if (verdicts.includes('Unverified')) return 'unverified';
  return 'OK';
}

export interface SentenceSpan {
  index: number;
  start: number;
  /** Exclusive. text === page.slice(start, end). */
  end: number;
  text: string;
  /** A "#"-style heading line (extraction skips headings, so these normally hold no claims). */
  heading: boolean;
}

/** Words whose trailing period does not end a sentence. Compared lower-case. */
const ABBREVIATIONS = new Set(['e.g', 'i.e', 'etc', 'vs', 'approx', 'incl', 'no', 'mr', 'mrs', 'ms', 'dr', 'inc', 'ltd', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec']);

/**
 * Split plain page text into sentences. Line breaks are hard boundaries (headings, list items and
 * paragraphs are separate lines in the converted page text). Inside a line, a sentence ends at
 * . ! or ? (plus closing quotes/brackets) followed by whitespace or the end of the line, except after
 * a known abbreviation or a single-letter initial. Decimals and versions ("3.0", "2.x") never end one,
 * because no whitespace follows their period.
 */
export function splitSentences(text: string): SentenceSpan[] {
  const spans: SentenceSpan[] = [];
  const push = (start: number, end: number, heading: boolean) => {
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    if (end > start) spans.push({ index: spans.length, start, end, text: text.slice(start, end), heading });
  };

  let lineStart = 0;
  while (lineStart <= text.length) {
    let lineEnd = text.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd);
    if (/^\s*#{1,6}\s/.test(line)) {
      push(lineStart, lineEnd, true);
    } else {
      let sentenceStart = lineStart;
      const enders = /[.!?]+["'”’)\]]*(?=\s|$)/g;
      for (const m of line.matchAll(enders)) {
        const before = line.slice(0, m.index!);
        const lastWord = (/([A-Za-z.]+)$/.exec(before)?.[1] ?? '').toLowerCase();
        if (m[0].startsWith('.') && (ABBREVIATIONS.has(lastWord) || /^[a-z]$/.test(lastWord))) continue;
        const end = lineStart + m.index! + m[0].length;
        push(sentenceStart, end, false);
        sentenceStart = end;
      }
      push(sentenceStart, lineEnd, false);
    }
    lineStart = lineEnd + 1;
  }
  return spans;
}

/** Put each claim in the sentence that contains its start offset. */
export function groupClaimsBySentence<C extends { id: string; start: number }>(
  sentences: SentenceSpan[],
  claims: C[],
): { groups: { sentence: SentenceSpan; claims: C[] }[]; outside: C[] } {
  const groups = sentences.map((sentence) => ({ sentence, claims: [] as C[] }));
  const outside: C[] = [];
  for (const claim of [...claims].sort((a, b) => a.start - b.start)) {
    const g = groups.find((x) => claim.start >= x.sentence.start && claim.start < x.sentence.end);
    if (g) g.claims.push(claim);
    else outside.push(claim);
  }
  return { groups, outside };
}
