// Locating a model-supplied quote in the page.
// Comparison tolerates TYPOGRAPHY only (curly vs straight quotes, dash variants, whitespace);
// the match is then mapped back to the original page offsets, so stored quotes are always
// real page text. There is deliberately no word-level fuzzy matching (precision over recall).

const CHAR_FOLD: Record<string, string> = {
  '‘': "'", '’': "'", '‚': "'", '‛': "'", '′': "'", // single quotes, prime
  '“': '"', '”': '"', '„': '"', '‟': '"', '″': '"', // double quotes
  '‐': '-', '‑': '-', '‒': '-', '–': '-', '—': '-', '―': '-', '−': '-', // dashes, minus
};

export interface NormalizedText {
  /** Folded text: typographic characters replaced, every whitespace run (incl. non-breaking) = one space. */
  text: string;
  /** map[i] = index in the ORIGINAL string of normalized character i. */
  map: number[];
}

export function normalizeForMatch(s: string): NormalizedText {
  let text = '';
  const map: number[] = [];
  let inSpace = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (/\s/.test(ch)) {
      // JS \s covers non-breaking ( ,  ) and other Unicode spaces.
      if (!inSpace) {
        text += ' ';
        map.push(i);
        inSpace = true;
      }
      continue;
    }
    inSpace = false;
    text += CHAR_FOLD[ch] ?? ch;
    map.push(i);
  }
  return { text, map };
}

export interface QuoteMatch {
  /** Offset in the original page. */
  start: number;
  /** Length in the original page (may differ from the quote's length, e.g. collapsed spaces). */
  length: number;
  /** Offset in the normalized page; used as the cursor for the next claim. */
  normStart: number;
}

/**
 * Find `quote` in the page. Prefers the first occurrence at or after `fromNorm` (normalized
 * offset), else the first occurrence anywhere. Only other tolerance: a final period the page
 * doesn't have. Returns null if not found.
 */
export function findQuote(page: NormalizedText, quote: string, fromNorm = 0): QuoteMatch | null {
  const q = normalizeForMatch(quote).text.trim();
  if (!q) return null;
  const candidates = q.endsWith('.') && q.length > 1 ? [q, q.slice(0, -1)] : [q];
  for (const c of candidates) {
    let idx = page.text.indexOf(c, fromNorm);
    if (idx === -1) idx = page.text.indexOf(c);
    if (idx !== -1) {
      const start = page.map[idx];
      const end = page.map[idx + c.length - 1] + 1;
      return { start, length: end - start, normStart: idx };
    }
  }
  return null;
}
