// Shared engine types. Pure data: no Forge, no I/O.

/** fact = checkable against the delivery record; opinion = subjective, skipped (CLAUDE.md rule 4). */
export type ClaimType = 'fact' | 'opinion';

export interface Claim {
  /** Stable within one extraction: c1, c2, ... in order of appearance. */
  id: string;
  /** The claim as a standalone sentence (pronouns resolved). */
  text: string;
  /** Exact substring of the page that states the claim (used for highlighting). */
  quote: string;
  /** Character offset of `quote` in the page text. */
  start: number;
  type: ClaimType;
}

/** A claim the model returned that failed validation in code. Reported, never silently dropped. */
export interface RejectedClaim {
  text: string;
  quote: string;
  reason: string;
}

export interface ExtractResult {
  claims: Claim[];
  rejected: RejectedClaim[];
}

/**
 * Supported / Contradicted / Unverified: the check ran.
 * Skipped: opinion, not checked (decided in code).
 * Error: the check could NOT be completed (unusable model reply, failed second check). Distinct
 * from Unverified, which means "checked, and the evidence doesn't settle it".
 */
export type Verdict = 'Supported' | 'Contradicted' | 'Unverified' | 'Skipped' | 'Error';
/** Verdicts a model may return. */
export type ModelVerdict = 'Supported' | 'Contradicted' | 'Unverified';

/** A word-for-word excerpt located in an evidence item (text as it appears in the evidence). */
export interface Excerpt {
  text: string;
  evidenceId: string;
}
export type Confidence = 'high' | 'medium' | 'low';

/** What one judging pass saw and said. Kept in the run output so the eval can tell
 *  retrieval misses (the right evidence wasn't shown) from judging errors. */
export interface PassRecord {
  evidenceMode: 'all' | 'selected';
  /** Citation ids shown to the model in this pass. */
  evidenceIds: string[];
  verdict?: ModelVerdict;
  confidence?: Confidence;
  reason?: string;
  /** Cited ids that were shown in this pass. */
  citations: string[];
  /** Cited ids that were NOT shown in this pass (hallucinated or out of scope): removed. */
  invalidCitations: string[];
  /** The excerpt the model quoted as proof (for Supported / Contradicted), as the model wrote it. */
  excerpt?: string;
  /** Where code found that excerpt in a cited item (typography-tolerant), or null if not found. */
  excerptMatch?: Excerpt | null;
  /** Set when the reply could not be used (bad JSON, truncated, wrong shape). */
  error?: { code: string; message: string };
}

export interface ClaimResult {
  claimId: string;
  text: string;
  quote: string;
  start: number;
  claimType: ClaimType;
  verdict: Verdict;
  confidence?: Confidence;
  /** Short, user-facing explanation. */
  reason: string;
  /** Valid citation ids backing the verdict (or, for Unverified, what was found). */
  citations: string[];
  /** Supported / Contradicted only: the verified evidence excerpt, for the panel to show. */
  excerpt?: Excerpt;
  /** Error only: why the check could not be completed. */
  error?: { code: string; message: string };
  firstPass?: PassRecord;
  secondCheck?: PassRecord;
  /** Code-side decisions (downgrades, disagreements), for transparency and the eval. */
  notes: string[];
}

export type EngineErrorCode =
  | 'truncated' // reply cut off (hit maxTokens): retry with a bigger budget or a smaller input
  | 'invalid-json' // reply is not parseable JSON
  | 'invalid-reply' // JSON, but not the expected shape
  | 'page-too-large'; // input over the v1 size limit

/** Thrown when an LLM reply (or input) can't be used at all. Callers decide how to surface it. */
export class EngineError extends Error {
  constructor(
    message: string,
    readonly code: EngineErrorCode,
    readonly raw?: string,
  ) {
    super(message);
    this.name = 'EngineError';
  }
}
