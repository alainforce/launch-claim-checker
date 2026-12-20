// Which evidence each judging pass sees. Deterministic, no LLM.
// - If the whole evidence set is small (<= allEvidenceMaxTokens), every pass sees all of it.
// - Otherwise the first pass sees a keyword-ranked selection plus items that must never be
//   missed, and the second check of a Contradicted verdict sees a MUCH WIDER selection that
//   always contains everything the first pass saw (a narrow first view can make a true claim
//   look contradicted, e.g. seeing descoped WL-120 but not shipped WL-119).

import { formatEvidence, formatEvidenceItem } from './formatEvidence';
import type { EvidenceItem, EvidenceSet } from './gatherEvidence';
import type { Claim } from './types';

export interface SelectionOptions {
  /** Send everything when the formatted evidence is at most this many (estimated) tokens. */
  allEvidenceMaxTokens: number;
  /** Ranked items (issues/pages) for the first pass when selecting. */
  firstPassTopK: number;
  /** Ranked items for the second check when selecting (plus everything the first pass saw). */
  verifyTopK: number;
  /** Most relevant descoped issues always added to the first pass (keyword score > 0; Kafka 4.4.0 had 66). */
  firstPassDescopedTopK: number;
  /** Same for the second check. */
  verifyDescopedTopK: number;
}

export const DEFAULT_SELECTION: SelectionOptions = {
  allEvidenceMaxTokens: 6000,
  firstPassTopK: 12,
  verifyTopK: 40,
  firstPassDescopedTopK: 5,
  verifyDescopedTopK: 15,
};

export interface EvidenceSelection {
  mode: 'all' | 'selected';
  /** Citation ids, in the evidence set's canonical order. */
  ids: string[];
}

/** Rough token estimate (~4 characters per token for English). Used only for the size switch. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

export function selectForFirstPass(claim: Claim, set: EvidenceSet, opts: SelectionOptions = DEFAULT_SELECTION): EvidenceSelection {
  if (fitsWhole(set, opts)) return { mode: 'all', ids: set.items.map((i) => i.id) };
  const ranked = rank(claim, set);
  return { mode: 'selected', ids: assemble(set, ranked.slice(0, opts.firstPassTopK), topDescoped(ranked, opts.firstPassDescopedTopK), []) };
}

export function selectForVerification(
  claim: Claim,
  set: EvidenceSet,
  firstPassIds: string[],
  opts: SelectionOptions = DEFAULT_SELECTION,
): EvidenceSelection {
  if (fitsWhole(set, opts)) return { mode: 'all', ids: set.items.map((i) => i.id) };
  const ranked = rank(claim, set);
  return { mode: 'selected', ids: assemble(set, ranked.slice(0, opts.verifyTopK), topDescoped(ranked, opts.verifyDescopedTopK), firstPassIds) };
}

function fitsWhole(set: EvidenceSet, opts: SelectionOptions): boolean {
  return estimateTokens(formatEvidence(set.items, set.release)) <= opts.allEvidenceMaxTokens;
}

/** The k descoped issues most relevant to the claim (ranking order; only keyword score > 0). */
function topDescoped(ranked: EvidenceItem[], k: number): EvidenceItem[] {
  return ranked.filter((i) => i.kind === 'issue' && i.delivery === 'descoped').slice(0, k);
}

/** ranked + the most relevant descoped issues + the release version + pages linked from chosen issues. */
function assemble(set: EvidenceSet, ranked: EvidenceItem[], descoped: EvidenceItem[], extraIds: string[]): string[] {
  const chosen = new Set<string>(extraIds);
  for (const item of set.items) if (item.kind === 'version' && item.isRelease) chosen.add(item.id);
  for (const item of [...ranked, ...descoped]) chosen.add(item.id);
  for (const id of [...chosen]) {
    const item = set.byId.get(id);
    if (item?.kind === 'issue') for (const p of item.linkedPageIds) chosen.add(p);
  }
  return set.items.filter((i) => chosen.has(i.id)).map((i) => i.id);
}

// ---------- keyword ranking (simple IDF-weighted term overlap) ----------

const STOPWORDS = new Set(
  'a an and are as at be by can for from has have in into is it its now of on or our so that the their them then there these they this to up was we were will with you your new all any each every just more most than also only'.split(' '),
);

export function terms(text: string): Set<string> {
  const out = new Set<string>();
  const words = text.toLowerCase().replace(/[‘’]/g, "'").match(/[a-z0-9]+(?:\.[a-z0-9]+)*/g) ?? [];
  for (let w of words) {
    if (STOPWORDS.has(w) || (w.length < 3 && !/\d/.test(w))) continue;
    if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1); // light plural stemming
    out.add(w);
  }
  return out;
}

/** Issues and pages ordered by relevance to the claim (ties keep canonical order). Zero scores excluded. */
export function rank(claim: Claim, set: EvidenceSet): EvidenceItem[] {
  const candidates = set.items.filter((i) => i.kind === 'issue' || i.kind === 'page');
  const docs = candidates.map((item) => ({
    item,
    all: terms(formatEvidenceItem(item, set.release)),
    title: terms(item.kind === 'issue' ? item.summary : item.kind === 'page' ? item.title : ''),
  }));
  const df = new Map<string, number>();
  for (const d of docs) for (const t of d.all) df.set(t, (df.get(t) ?? 0) + 1);
  const n = docs.length;
  const claimTerms = terms(`${claim.text} ${claim.quote}`);

  return docs
    .map((d, index) => {
      let score = 0;
      for (const t of claimTerms) {
        if (!d.all.has(t)) continue;
        const idf = Math.log(1 + n / (df.get(t) ?? 1));
        score += d.title.has(t) ? 2 * idf : idf; // matches in the summary/title count double
      }
      return { item: d.item, score, index };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((s) => s.item);
}
