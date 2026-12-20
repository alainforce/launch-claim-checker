// The check worker's logic, with everything outside it injected (worker.ts wires in Forge storage, the
// queue and @forge/llm; worker.test.ts runs this file against fakes, without the Forge runtime).
//
// Async worker for claim checks. Runs LLM calls only: asUser() is unavailable in async workers, so all
// Jira / Confluence reading happened in the start resolver, which stored a snapshot.
//
// Delivery is at least once, so every step is idempotent:
// - extract: if the claim list already exists, only re-push events for claims still queued;
// - judge:   skips a slot that is already verifying or final;
// - verify:  skips a slot that is already final.
// Each worker writes only its own claim's slot, so claims that finished keep their results when others
// fail. Failures end as a final Error result (or a run error for extraction), never as a claim stuck
// "pending".
//
// Logs carry ids, HTTP status and error codes only: never page text, claims or LLM error messages.

import type { AsyncEvent } from '@forge/events';
import { EngineError, extractClaims, gatherEvidence, judgeFirstPass, judgeSecondCheck, type ClaimResult, type Llm } from '@lans/engine';
import { EXTRACT_MODEL, JUDGE_MODEL } from '@lans/forge/models';
import {
  errorResult,
  isRetryableLlmError,
  llmErrorInfo,
  llmFailure,
  llmRetryDelays,
  MAX_FACT_CLAIMS,
  tooManyClaimsMessage,
  withRetry,
  type CheckRun,
  type ClaimList,
  type SlotState,
  type Snapshot,
  type WorkerEvent,
} from '@lans/check';

/** Everything the worker touches outside its own logic (injectable for tests). */
export interface WorkerDeps {
  getRun: (runId: string) => Promise<CheckRun | undefined>;
  putRun: (run: CheckRun) => Promise<unknown>;
  getClaims: (runId: string) => Promise<ClaimList | undefined>;
  putClaims: (runId: string, list: ClaimList) => Promise<unknown>;
  getSlot: (runId: string, claimId: string) => Promise<SlotState | undefined>;
  putSlot: (runId: string, claimId: string, slot: SlotState) => Promise<unknown>;
  getSnapshot: (run: CheckRun) => Promise<Snapshot>;
  pushEvents: (events: WorkerEvent[]) => Promise<void>;
  /** One LLM call for a model, without retries (the worker adds them). */
  llm: (model: string) => Llm;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  log: Pick<Console, 'log' | 'warn' | 'error'>;
}

type Where = { kind: WorkerEvent['kind']; runId: string; claimId?: string };

export function createWorker(deps: WorkerDeps): (event: AsyncEvent<WorkerEvent & Record<string, unknown>>) => Promise<void> {
  const { log } = deps;

  function retryingLlm(model: string, where: Where): Llm {
    const llm = deps.llm(model);
    // The per-minute limits (429 FORGE_LLMS_TOKEN_LIMIT_EXCEEDED / RATE_LIMIT_EXCEEDED) get the long schedule
    // (165 s); other retryable errors the short one (2/5/12 s). The hourly quota is not retried at all.
    return (messages, options) =>
      withRetry(() => llm(messages, options), {
        delays: llmRetryDelays,
        isRetryable: isRetryableLlmError,
        sleep: deps.sleep,
        onRetry: (e, attempt, waitMs) => log.warn(`llm retry ${JSON.stringify({ ...where, attempt, waitMs, ...llmErrorInfo(e) })}`),
      });
  }

  /** Logs a claim that ended as Error inside the engine (e.g. an unreadable model reply). */
  function logErrorResult(where: Where, result: ClaimResult): void {
    if (result.verdict === 'Error') log.warn(`claim error ${JSON.stringify({ ...where, code: result.error?.code ?? 'unknown' })}`);
  }

  function logFailure(where: Where, e: unknown, result: string): void {
    log.error(`llm failed ${JSON.stringify({ ...where, result, ...llmErrorInfo(e) })}`);
  }

  async function extract(run: CheckRun): Promise<void> {
    const where: Where = { kind: 'extract', runId: run.runId };
    const existing = await deps.getClaims(run.runId);
    if (existing) {
      // A retried extract event: the work is done; make sure no queued claim was left without its event.
      const queued = [];
      for (const c of existing.claims) if ((await deps.getSlot(run.runId, c.id))?.state === 'queued') queued.push(c.id);
      await deps.pushEvents(queued.map((claimId) => ({ kind: 'judge', runId: run.runId, claimId })));
      return;
    }

    const snapshot = await deps.getSnapshot(run);
    let extraction;
    try {
      // Section-wise: up to EXTRACT_CONCURRENCY calls in parallel inside this one event (300 s limit).
      extraction = await extractClaims(snapshot.pageText, retryingLlm(EXTRACT_MODEL, where), { title: run.pageTitle });
    } catch (e) {
      const failure = llmFailure(e, deps.now());
      if (failure) logFailure(where, e, failure.code);
      else log.error(`extract failed ${JSON.stringify({ ...where, ...(e instanceof EngineError ? { code: e.code } : llmErrorInfo(e)) })}`);
      const why = failure ? failure.message : e instanceof EngineError ? `${e.message} (${e.code})` : e instanceof Error ? e.message : String(e);
      await deps.putRun({ ...run, status: 'error', error: `The claims could not be extracted: ${why}` });
      return;
    }

    // Size limit (cost guard): a page with more fact claims than this is not judged at all.
    const facts = extraction.claims.filter((c) => c.type !== 'opinion').length;
    log.log(`check extract size ${JSON.stringify({ claims: extraction.claims.length, facts, limit: MAX_FACT_CLAIMS })}`);
    if (facts > MAX_FACT_CLAIMS) {
      await deps.putRun({ ...run, status: 'error', error: tooManyClaimsMessage(facts, MAX_FACT_CLAIMS) });
      return;
    }

    // Opinions are final at once (no model call); facts are queued for judging.
    const set = gatherEvidence(snapshot.release, snapshot.pages);
    const toJudge: string[] = [];
    for (const claim of extraction.claims) {
      if (claim.type === 'opinion') {
        const outcome = await judgeFirstPass(claim, set, retryingLlm(JUDGE_MODEL, where)); // no LLM call for opinions
        if (outcome.kind === 'final') await deps.putSlot(run.runId, claim.id, { state: 'final', result: outcome.result });
      } else {
        await deps.putSlot(run.runId, claim.id, { state: 'queued' });
        toJudge.push(claim.id);
      }
    }
    // Claims last: their presence marks the extraction as complete (see the retry branch above).
    await deps.putClaims(run.runId, { claims: extraction.claims, rejected: extraction.rejected.length });
    await deps.putRun({ ...run, status: 'judging' });
    await deps.pushEvents(toJudge.map((claimId) => ({ kind: 'judge', runId: run.runId, claimId })));
  }

  async function judge(run: CheckRun, claimId: string): Promise<void> {
    const where: Where = { kind: 'judge', runId: run.runId, claimId };
    const slot = await deps.getSlot(run.runId, claimId);
    if (slot && slot.state !== 'queued') return; // already verifying or final (duplicate delivery)
    const claim = (await deps.getClaims(run.runId))?.claims.find((c) => c.id === claimId);
    if (!claim) throw new Error(`Claim ${claimId} not found in run ${run.runId}`);

    const snapshot = await deps.getSnapshot(run);
    const set = gatherEvidence(snapshot.release, snapshot.pages);
    try {
      const outcome = await judgeFirstPass(claim, set, retryingLlm(JUDGE_MODEL, where));
      if (outcome.kind === 'final') {
        logErrorResult(where, outcome.result);
        await deps.putSlot(run.runId, claimId, { state: 'final', result: outcome.result });
        return;
      }
      // A proven first-pass Contradicted: the independent second check runs as its own event,
      // so a retry repeats one model call, not two.
      await deps.putSlot(run.runId, claimId, { state: 'verifying', pending: outcome.pending });
      await deps.pushEvents([{ kind: 'verify', runId: run.runId, claimId }]);
    } catch (e) {
      const failure = llmFailure(e, deps.now());
      if (!failure) throw e;
      logFailure(where, e, failure.code);
      await deps.putSlot(run.runId, claimId, { state: 'final', result: errorResult(claim, failure.code, failure.message) });
    }
  }

  async function verify(run: CheckRun, claimId: string): Promise<void> {
    const where: Where = { kind: 'verify', runId: run.runId, claimId };
    const slot = await deps.getSlot(run.runId, claimId);
    if (!slot || slot.state !== 'verifying') return; // final already (duplicate delivery)
    const snapshot = await deps.getSnapshot(run);
    const set = gatherEvidence(snapshot.release, snapshot.pages);
    try {
      const result = await judgeSecondCheck(slot.pending, set, retryingLlm(JUDGE_MODEL, where));
      logErrorResult(where, result);
      await deps.putSlot(run.runId, claimId, { state: 'final', result });
    } catch (e) {
      const failure = llmFailure(e, deps.now());
      if (!failure) throw e;
      logFailure(where, e, failure.code);
      await deps.putSlot(run.runId, claimId, {
        state: 'final',
        result: errorResult(slot.pending.claim, failure.code, `the possible conflict could not be confirmed: ${failure.message}`),
      });
    }
  }

  return async function handle(event) {
    const body = event.body as WorkerEvent;
    const run = await deps.getRun(body.runId);
    if (!run) {
      log.warn(`check worker: run ${body.runId} not found; event ignored`);
      return;
    }
    if (run.status === 'error') return;
    try {
      if (body.kind === 'extract') await extract(run);
      else if (body.kind === 'judge') await judge(run, body.claimId);
      else await verify(run, body.claimId);
    } catch (e) {
      // Last line of defence: record the failure instead of letting the event retry into a stuck state.
      const message = e instanceof Error ? e.message : String(e);
      log.error(`check worker ${body.kind} ${body.runId} failed:`, message);
      if (body.kind === 'extract') {
        await deps.putRun({ ...run, status: 'error', error: `The claims could not be extracted: ${message}` });
      } else {
        const claim = (await deps.getClaims(run.runId))?.claims.find((c) => c.id === body.claimId);
        if (claim) await deps.putSlot(run.runId, claim.id, { state: 'final', result: errorResult(claim, 'internal', message) });
      }
    }
  };
}
