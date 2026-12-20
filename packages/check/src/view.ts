// The panel's view of a run: claims grouped under their sentence (one wrong sentence = one red row,
// even with several Contradicted claims), progress, and the labelled excerpts:
// - Supported: "Found in <id>" (first pass excerpt);
// - Contradicted: "Found in <id>" (first pass, primary) AND "Confirmed by <id>" (second check).
// Excerpts are shown in full here; they are the exact text code verified.

import { groupClaimsBySentence, normalizeForMatch, sentenceVerdict, splitSentences, type Claim, type ClaimResult, type SentenceVerdict, type Verdict } from '@lans/engine';
import type { CheckRun, ClaimList, SlotState } from './model';

export interface ExcerptView {
  evidenceId: string;
  text: string;
}

export interface ClaimView {
  id: string;
  text: string;
  quote: string;
  verdict: Verdict | 'pending' | 'verifying';
  reason?: string;
  citations: string[];
  found?: ExcerptView;
  confirmed?: ExcerptView;
  /**
   * Contradicted only: the independent second check confirmed it with the SAME excerpt from the SAME source
   * as the first pass. The excerpt is then shown once (`found`), with this flag, and `confirmed` is omitted.
   */
  confirmedSame?: boolean;
  notes: string[];
}

/** Same source and the same text, ignoring typography (quotes, dashes, spaces) and a final full stop. */
export function sameExcerpt(a: ExcerptView, b: ExcerptView): boolean {
  const norm = (s: string) => normalizeForMatch(s).text.trim().replace(/\.$/, '');
  return a.evidenceId === b.evidenceId && norm(a.text) === norm(b.text);
}

/**
 * Row state of one sentence:
 * - the roll-up of its claims (has-mistake / unverified / OK / error), or 'pending' while checking;
 * - 'opinion': every claim in it is an opinion (skipped, not checked);
 * - 'no-claims': extraction found nothing to check in it (shown, so a dropped sentence is visible).
 */
export type RowVerdict = SentenceVerdict | 'pending' | 'opinion' | 'no-claims';

export interface SentenceView {
  index: number;
  text: string;
  start: number;
  verdict: RowVerdict;
  claims: ClaimView[];
}

/** One count per row state; they always add up to the number of (non-heading) sentences. */
export interface RowCounts {
  mistakes: number;
  unverified: number;
  ok: number;
  opinions: number;
  noClaims: number;
  errors: number;
  pending: number;
}

export interface CheckView {
  runId: string;
  status: 'extracting' | 'judging' | 'done' | 'error';
  error?: string;
  projectKey: string;
  release: string;
  pageVersion: number;
  createdAt: string;
  notes: string[];
  /** Fact and opinion claims; done = final verdicts. */
  progress: { done: number; total: number };
  /** Every non-heading sentence of the page, in page order (empty while claims are being extracted). */
  sentences: SentenceView[];
  /** Claims whose start is not inside any sentence (should not happen; shown, never hidden). */
  outside: ClaimView[];
  counts: RowCounts;
}

function claimView(claim: Claim, slot: SlotState | undefined): ClaimView {
  const base = { id: claim.id, text: claim.text, quote: claim.quote, citations: [] as string[], notes: [] as string[] };
  if (!slot || slot.state === 'queued') return { ...base, verdict: 'pending' };
  if (slot.state === 'verifying') {
    const first = slot.pending.first;
    return { ...base, verdict: 'verifying', reason: first.reason, citations: first.citations, ...(first.excerptMatch ? { found: first.excerptMatch } : {}) };
  }
  const r: ClaimResult = slot.result;
  const view: ClaimView = { ...base, verdict: r.verdict, reason: r.reason, citations: r.citations, notes: r.notes };
  if (r.verdict === 'Supported' && r.excerpt) view.found = r.excerpt;
  if (r.verdict === 'Contradicted') {
    if (r.firstPass?.excerptMatch) view.found = r.firstPass.excerptMatch;
    if (r.secondCheck?.excerptMatch) {
      if (view.found && sameExcerpt(view.found, r.secondCheck.excerptMatch)) view.confirmedSame = true;
      else view.confirmed = r.secondCheck.excerptMatch;
    }
  }
  return view;
}

export function buildCheckView(run: CheckRun, pageText: string, list: ClaimList | undefined, slots: Map<string, SlotState>): CheckView {
  const header = {
    runId: run.runId,
    projectKey: run.projectKey,
    release: run.release,
    pageVersion: run.pageVersion,
    createdAt: run.createdAt,
    notes: run.notes,
  };
  const empty: RowCounts = { mistakes: 0, unverified: 0, ok: 0, opinions: 0, noClaims: 0, errors: 0, pending: 0 };
  if (run.status === 'error') return { ...header, status: 'error', error: run.error, progress: { done: 0, total: 0 }, sentences: [], outside: [], counts: empty };
  if (!list) return { ...header, status: 'extracting', progress: { done: 0, total: 0 }, sentences: [], outside: [], counts: empty };

  const views = new Map(list.claims.map((c) => [c.id, claimView(c, slots.get(c.id))]));
  const { groups, outside } = groupClaimsBySentence(splitSentences(pageText), list.claims);
  const sentences: SentenceView[] = groups
    .filter((g) => !g.sentence.heading || g.claims.length > 0)
    .map((g) => {
      const claims = g.claims.map((c) => views.get(c.id)!);
      const finals = claims.filter((c) => c.verdict !== 'pending' && c.verdict !== 'verifying').map((c) => c.verdict as Verdict);
      let verdict: RowVerdict;
      if (claims.length === 0) verdict = 'no-claims';
      // A confirmed mistake shows at once; otherwise the sentence waits for all of its claims.
      else if (finals.includes('Contradicted')) verdict = 'has-mistake';
      else if (finals.length < claims.length) verdict = 'pending';
      else if (finals.every((v) => v === 'Skipped')) verdict = 'opinion';
      else verdict = sentenceVerdict(finals);
      return { index: g.sentence.index, text: g.sentence.text, start: g.sentence.start, verdict, claims };
    });

  const done = [...views.values()].filter((v) => v.verdict !== 'pending' && v.verdict !== 'verifying').length;
  const count = (v: RowVerdict) => sentences.filter((s) => s.verdict === v).length;
  return {
    ...header,
    status: done === list.claims.length ? 'done' : 'judging',
    progress: { done, total: list.claims.length },
    sentences,
    outside: outside.map((c) => views.get(c.id)!),
    counts: {
      mistakes: count('has-mistake'),
      unverified: count('unverified'),
      ok: count('OK'),
      opinions: count('opinion'),
      noClaims: count('no-claims'),
      errors: count('error'),
      pending: count('pending'),
    },
  };
}
