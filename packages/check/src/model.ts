// What a check stores. Written by:
// - the start resolver (as the user): CheckRun, the evidence Snapshot, the index keys;
// - the extract worker: the claim list, one 'queued' slot per fact claim, run.status = 'judging';
// - judge / verify workers: their own claim's slot only.
// "Done" is computed from the slots when read, so no worker ever updates a shared counter.

import type { Claim, ClaimResult, ConfluencePageInput, PendingContradiction, ReleaseInput } from '@lans/engine';

export type RunStatus = 'extracting' | 'judging' | 'error';

export interface RunModels {
  extract: string;
  judge: string;
}

export interface CheckRun {
  formatVersion: 1;
  runId: string;
  /** Engine PROMPT_VERSION the run was made with (results from older prompts are not reused). */
  promptVersion: number;
  /** Models the run was made with (results from other models are not reused). Missing on runs made before
   *  2026-11-18 (mylans 6.2.0 and earlier): those are never reused. */
  models?: RunModels;
  /** From the resolver's invocation context, never from a payload. Workers never see it. */
  accountId: string;
  pageId: string;
  pageVersion: number;
  pageTitle: string;
  projectKey: string;
  release: string;
  createdAt: string;
  status: RunStatus;
  error?: string;
  /** Number of snapshot chunks (the snapshot can exceed one 240 KiB value). */
  snapshotChunks: number;
  /** Reader notes and evidence warnings shown to the user. */
  notes: string[];
}

/** Everything the workers need, read as the user by the start resolver (workers cannot call Jira or
 *  Confluence as the user: asUser() is unavailable in async workers). */
export interface Snapshot {
  pageText: string;
  release: ReleaseInput;
  pages: ConfluencePageInput[];
}

export type SlotState =
  | { state: 'queued' }
  | { state: 'verifying'; pending: PendingContradiction }
  | { state: 'final'; result: ClaimResult };

export interface ClaimList {
  claims: Claim[];
  rejected: number;
}

/** Async event bodies. Only ids: everything else is read from storage. */
export type WorkerEvent =
  | { kind: 'extract'; runId: string }
  | { kind: 'judge'; runId: string; claimId: string }
  | { kind: 'verify'; runId: string; claimId: string };

/** A final Error result for a claim whose check could not be completed (e.g. the LLM stayed rate-limited). */
export function errorResult(claim: Claim, code: string, message: string): ClaimResult {
  return {
    claimId: claim.id,
    text: claim.text,
    quote: claim.quote,
    start: claim.start,
    claimType: claim.type,
    verdict: 'Error',
    reason: `This claim could not be checked: ${message}`,
    citations: [],
    error: { code, message },
    notes: [],
  };
}
