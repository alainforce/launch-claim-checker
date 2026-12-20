import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Claim, ClaimResult, PassRecord } from '@lans/engine';
import { accountIdFromContext, AccountError } from './account';
import { claimsKey, isValidKvsKey, KeyError, lastRunKey, newRunId, quotaKey, runIndexKey, runKey, slotKey, slotPrefix, snapshotKey } from './keys';
import { errorResult, type CheckRun, type SlotState } from './model';
import { canReuse, chunkString, dailyCheckLimit, DAILY_CHECK_LIMIT, MAX_CHECK_PAGE_CHARS, MAX_FACT_CLAIMS, MAX_RELEASE_ISSUES, pageTooLongMessage, releaseTooLargeMessage, tooManyClaimsMessage, isRetryableLlmError, isRequestLimitError, isTokenLimitError, isUsageQuotaError, LLM_BUSY_MESSAGE, LLM_RETRY_DELAYS_MS, llmErrorInfo, llmFailure, llmRetryDelays, nextUtcHourLabel, usageQuotaMessage, quotaInfo, quotaMessage, RetriesExhaustedError, STUCK_AFTER_MS, TOKEN_LIMIT_RETRY_DELAYS_MS, utcDayOf, withRetry } from './policy';
import { buildCheckView } from './view';

const USER = accountIdFromContext({ accountId: '712020:2f7f9a71-029b-436d-a702-002f2757252d' });
const OTHER = accountIdFromContext({ accountId: '557058:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
const SCOPE = { pageId: '4915201', pageVersion: 3, projectKey: 'WL', release: '3.0' };

// --- Account id: only from the invocation context ---------------------------------------------------

test('account id comes only from the invocation context', () => {
  assert.equal(USER, '712020:2f7f9a71-029b-436d-a702-002f2757252d');
  for (const bad of [undefined, null, {}, { accountId: 42 }, { accountId: '' }, { accountId: 'x y' }, { accountId: '../../etc' }]) {
    assert.throws(() => accountIdFromContext(bad), AccountError, JSON.stringify(bad));
  }
});

test('plain functions (Rovo actions) carry the user as context.principal.accountId', () => {
  assert.equal(accountIdFromContext({ principal: { accountId: USER } }), USER);
  assert.equal(accountIdFromContext({ accountId: USER, principal: { accountId: USER } }), USER);
  for (const bad of [{ principal: null }, { principal: {} }, { principal: { accountId: 'x y' } }, { principal: { accountId: 7 } }]) {
    assert.throws(() => accountIdFromContext(bad), AccountError, JSON.stringify(bad));
  }
  assert.throws(() => accountIdFromContext({ accountId: USER, principal: { accountId: '712020:someone-else-0000' } }), /two different users/);
});

test('per-user keys cannot be built from a raw string (enforced by the type checker)', () => {
  const fromPayload: string = '712020:2f7f9a71-029b-436d-a702-002f2757252d';
  // @ts-expect-error a payload string is not a ContextAccountId
  assert.ok(runIndexKey(SCOPE, fromPayload));
  // @ts-expect-error a payload string is not a ContextAccountId
  assert.ok(lastRunKey('4915201', fromPayload));
});

// --- Keys ---------------------------------------------------------------------------------------------

test('keys satisfy the KVS format and scope runs by user, page version and release', () => {
  const runId = newRunId(Date.UTC(2026, 10, 18), () => 0.5);
  const keys = [runIndexKey(SCOPE, USER), lastRunKey('4915201', USER), runKey(runId), snapshotKey(runId, 0), claimsKey(runId), slotKey(runId, 'c12'), slotPrefix(runId), quotaKey('2026-11-18')];
  for (const k of keys) assert.ok(isValidKvsKey(k), k);
  assert.notEqual(runIndexKey(SCOPE, USER), runIndexKey(SCOPE, OTHER));
  assert.notEqual(runIndexKey(SCOPE, USER), runIndexKey({ ...SCOPE, pageVersion: 4 }, USER));
  assert.notEqual(runIndexKey(SCOPE, USER), runIndexKey({ ...SCOPE, release: '3.1' }, USER));
  // Free text never reaches the key (release names may contain any character).
  assert.ok(isValidKvsKey(runIndexKey({ ...SCOPE, release: 'v3 (beta) / "big" é' }, USER)));
  assert.ok(!runIndexKey(SCOPE, USER).includes(USER));
});

test('malformed ids are rejected before they reach storage', () => {
  assert.throws(() => runIndexKey({ ...SCOPE, pageId: '12/../3' }, USER), KeyError);
  assert.throws(() => runIndexKey({ ...SCOPE, pageVersion: 0 }, USER), KeyError);
  assert.throws(() => runKey('chk:v1:run:x'), KeyError);
  assert.throws(() => slotKey(newRunId(), 'c1:evil'), KeyError);
  assert.throws(() => quotaKey('today'), KeyError);
});

// --- Reuse --------------------------------------------------------------------------------------------

const NOW = Date.parse('2026-11-18T12:00:00Z');
const run = (over: Partial<CheckRun> = {}): CheckRun => ({
  formatVersion: 1, runId: 'rabc123456', promptVersion: 1, models: { extract: 'claude-sonnet-5', judge: 'claude-sonnet-5' }, accountId: USER, pageId: '4915201', pageVersion: 3, pageTitle: 'Draft',
  projectKey: 'WL', release: '3.0', createdAt: '2026-11-18T11:50:00Z', status: 'judging', snapshotChunks: 1, notes: [], ...over,
});

test('reuse only when page version, release, prompt version and both models match; not on re-check, error, or stuck', () => {
  const models = { extract: 'claude-sonnet-5', judge: 'claude-sonnet-5' };
  const req = { pageVersion: 3, projectKey: 'WL', release: '3.0', promptVersion: 1, models, recheck: false, now: NOW };
  assert.equal(canReuse(undefined, false, req), false);
  assert.equal(canReuse(run(), true, req), true);
  assert.equal(canReuse(run(), false, req), true, 'running: no duplicate check');
  assert.equal(canReuse(run(), true, { ...req, recheck: true }), false);
  assert.equal(canReuse(run({ status: 'error' }), false, req), false);
  // Every field of the question must match; each mismatch alone prevents reuse.
  assert.equal(canReuse(run(), true, { ...req, pageVersion: 4 }), false, 'page version');
  assert.equal(canReuse(run(), true, { ...req, projectKey: 'XY' }), false, 'project');
  assert.equal(canReuse(run(), true, { ...req, release: '3.1' }), false, 'release');
  assert.equal(canReuse(run(), true, { ...req, promptVersion: 2 }), false, 'prompt version');
  assert.equal(canReuse(run(), true, { ...req, models: { ...models, extract: 'claude-haiku-5' } }), false, 'extract model');
  assert.equal(canReuse(run(), true, { ...req, models: { ...models, judge: 'claude-opus-5' } }), false, 'judge model');
  // Runs made before models were recorded (mylans <= 6.2.0) are never reused.
  assert.equal(canReuse(run({ models: undefined }), true, req), false, 'no models recorded');
  const old = new Date(NOW - STUCK_AFTER_MS - 1000).toISOString();
  assert.equal(canReuse(run({ createdAt: old }), false, req), false, 'stuck');
  assert.equal(canReuse(run({ createdAt: old }), true, req), true, 'old but finished');
  assert.equal(utcDayOf(Date.parse('2026-11-18T23:59:59-05:00')), '2026-11-19');
});

// --- Daily limit -------------------------------------------------------------------------------------

test('daily limit: LANS_DAILY_CHECK_LIMIT if it is a whole number 0..100, else the constant (5)', () => {
  assert.equal(DAILY_CHECK_LIMIT, 5);
  assert.equal(dailyCheckLimit(undefined), 5, 'missing (production fallback)');
  assert.equal(dailyCheckLimit(''), 5);
  assert.equal(dailyCheckLimit('20'), 20, 'development');
  assert.equal(dailyCheckLimit(' 7 '), 7);
  assert.equal(dailyCheckLimit('0'), 0, 'pause switch');
  assert.equal(dailyCheckLimit('100'), 100);
  for (const bad of ['101', '1000', '-1', '2.5', 'abc', '5 checks', '1e3']) assert.equal(dailyCheckLimit(bad), 5, bad);
});

test('quota texts follow the limit in force (no number is hard-coded in the panel)', () => {
  assert.deepEqual(quotaInfo(5, 2), {
    limit: 5, used: 2, left: 3, canStart: true,
    summary: 'This site: 3 of 5 new checks left today.',
    recheckText: "Runs a new check and uses one of today's 5 (3 left).",
  });
  const dev = quotaInfo(20, 0);
  assert.equal(dev.summary, 'This site: 20 of 20 new checks left today.');
  assert.equal(dev.recheckText, "Runs a new check and uses one of today's 20 (20 left).");
  const used = quotaInfo(5, 7); // the limit was lowered after checks were made today
  assert.equal(used.left, 0);
  assert.equal(used.canStart, false);
  assert.equal(used.recheckText, quotaMessage(5));
  assert.match(used.summary, /0 of 5 new checks left today/);
  assert.equal(quotaInfo(1, 0).summary, 'This site: 1 of 1 new check left today.');
  const paused = quotaInfo(0, 0);
  assert.equal(paused.canStart, false);
  assert.match(paused.summary, /paused/);
  assert.match(quotaMessage(0), /paused/);
});

test('size limits: starting points and the texts users see', () => {
  assert.equal(MAX_RELEASE_ISSUES, 150);
  assert.equal(MAX_FACT_CLAIMS, 60);
  assert.equal(MAX_CHECK_PAGE_CHARS, 12_000);
  assert.equal(pageTooLongMessage(15234, 12000), 'This page is too long to check (15,234 characters). This version checks pages up to 12,000 characters: check a shorter page, or split this one.');
  assert.equal(releaseTooLargeMessage('4.4.0', 150), 'Release "4.4.0" has more than 150 issues (counting issues moved out of it). This version checks releases with up to 150 issues.');
  assert.equal(tooManyClaimsMessage(99, 60), 'This page has 99 claims to check. This version checks up to 60 claims per page: check a shorter page, or split this one.');
});

// --- Retry --------------------------------------------------------------------------------------------

test('LLM errors worth retrying: 429, 500, 502, 503, 504, 529; same 3 retries and delays as before', async () => {
  const withStatus = (status: unknown) => Object.assign(new Error('x'), { status });
  for (const s of [429, 500, 502, 503, 504, 529]) assert.equal(isRetryableLlmError(withStatus(s)), true, String(s));
  for (const s of [400, 401, 403, 404, 413, 422, 501, undefined, 'abc']) assert.equal(isRetryableLlmError(withStatus(s)), false, String(s));
  assert.equal(isRetryableLlmError(new Error('truncated')), false);
  assert.equal(isRetryableLlmError(null), false);
  assert.deepEqual(LLM_RETRY_DELAYS_MS, [2_000, 5_000, 12_000], 'retry limits unchanged');

  // A 502 that keeps failing: 4 attempts (1 + 3 retries) with the usual delays, then RetriesExhaustedError.
  const slept: number[] = [];
  let calls = 0;
  const badGateway = Object.assign(new Error('<html><head><title>502 Bad Gateway</title></head></html>'), { status: 502 });
  await assert.rejects(
    withRetry(async () => { calls++; throw badGateway; }, { delays: LLM_RETRY_DELAYS_MS, isRetryable: isRetryableLlmError, sleep: async (ms) => void slept.push(ms) }),
    RetriesExhaustedError,
  );
  assert.equal(calls, 4);
  assert.deepEqual(slept, LLM_RETRY_DELAYS_MS);
  // A 504 once, then success: one retry.
  calls = 0;
  const gatewayTimeout = Object.assign(new Error('504'), { status: 504 });
  assert.equal(await withRetry(async () => (++calls === 1 ? Promise.reject(gatewayTimeout) : 'ok'), { delays: LLM_RETRY_DELAYS_MS, isRetryable: isRetryableLlmError, sleep: async () => {} }), 'ok');
  assert.equal(calls, 2);
});

test('rate-limited LLM calls are retried with the given delays, then give up; other errors propagate at once', async () => {
  const slept: number[] = [];
  const sleep = async (ms: number) => void slept.push(ms);
  const rateLimited = Object.assign(new Error('429'), { status: 429 });
  const isRetryable = (e: unknown) => (e as { status?: number }).status === 429;

  let calls = 0;
  assert.equal(await withRetry(async () => (++calls < 3 ? Promise.reject(rateLimited) : 'ok'), { delays: [1, 2, 3], isRetryable, sleep }), 'ok');
  assert.deepEqual(slept, [1, 2]);

  slept.length = 0;
  calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw rateLimited; }, { delays: [1, 2, 3], isRetryable, sleep }), RetriesExhaustedError);
  assert.equal(calls, 4);
  assert.deepEqual(slept, [1, 2, 3]);

  calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new Error('boom'); }, { delays: [1, 2, 3], isRetryable, sleep }), /boom/);
  assert.equal(calls, 1);
});

test('snapshot chunks join back exactly', () => {
  const s = 'é'.repeat(120_001);
  const chunks = chunkString(s, 50_000);
  assert.equal(chunks.length, 3);
  assert.equal(chunks.join(''), s);
  assert.deepEqual(chunkString(''), ['']);
});

// --- View ---------------------------------------------------------------------------------------------

const draft = JSON.parse(readFileSync(join(__dirname, '../../../fixtures/demo/launch-draft.json'), 'utf8')).body as string;
const at = (quote: string) => {
  const i = draft.indexOf(quote);
  assert.ok(i >= 0, quote);
  return i;
};
const claim = (id: string, quote: string, type: Claim['type'] = 'fact'): Claim => ({ id, text: quote, quote, start: at(quote), type });
const pass = (excerpt: string, id: string): PassRecord => ({ evidenceMode: 'all', evidenceIds: [id], citations: [id], invalidCitations: [], verdict: 'Contradicted', excerpt, excerptMatch: { text: excerpt, evidenceId: id } });
const result = (c: Claim, verdict: ClaimResult['verdict'], extra: Partial<ClaimResult> = {}): ClaimResult => ({
  claimId: c.id, text: c.text, quote: c.quote, start: c.start, claimType: c.type, verdict, reason: `${verdict} because`, citations: [], notes: [], ...extra,
});

test('view: claims grouped by sentence, one row per wrong sentence, both labelled excerpts, progress', () => {
  const c1 = claim('c1', 'The labor cost estimate now appears right in the schedule view');
  const c2 = claim('c2', 'includes holiday pay rates');
  const c3 = claim('c3', 'Each location can now schedule up to 500 staff');
  const c4 = claim('c4', 'Export schedules to CSV in one click');
  const c5 = claim('c5', 'Wardloom is the scheduling tool clinic managers love most', 'opinion');
  const c6 = claim('c6', 'Clock-in now checks that staff are on site using a geofence');
  const slots = new Map<string, SlotState>([
    ['c1', { state: 'final', result: result(c1, 'Supported', { citations: ['WL-17'], excerpt: { text: 'Shows the estimated labor cost', evidenceId: 'WL-17' } }) }],
    ['c2', { state: 'final', result: result(c2, 'Contradicted', { citations: ['WL-19'], firstPass: pass('Holiday pay multipliers are not applied', 'WL-19'), secondCheck: pass('closed as Won\'t Do', 'WL-19'), excerpt: { text: "closed as Won't Do", evidenceId: 'WL-19' } }) }],
    ['c3', { state: 'verifying', pending: { claim: c3, first: pass('500 was tested and is not supported', 'WL-5'), firstEvidenceIds: ['WL-5'], notes: [] } }],
    ['c4', { state: 'queued' }],
    ['c5', { state: 'final', result: result(c5, 'Skipped') }],
  ]);
  const view = buildCheckView(run(), draft, { claims: [c3, c1, c2, c4, c5, c6], rejected: 0 }, slots);

  assert.equal(view.status, 'judging');
  assert.deepEqual(view.progress, { done: 3, total: 6 });
  const withClaims = view.sentences.filter((s) => s.claims.length > 0);
  const bySentence = withClaims.map((s) => [s.text.slice(0, 30), s.verdict, s.claims.map((c) => `${c.id}:${c.verdict}`).join(',')]);
  assert.deepEqual(bySentence, [
    ['Each location can now schedule', 'pending', 'c3:verifying'],
    ['Export schedules to CSV in one', 'pending', 'c4:pending'],
    ['The labor cost estimate now ap', 'has-mistake', 'c1:Supported,c2:Contradicted'], // one row for two claims
    ['Clock-in now checks that staff', 'pending', 'c6:pending'], // no slot yet
    ['Wardloom is the scheduling too', 'opinion', 'c5:Skipped'], // opinions are counted on their own
  ]);
  const holiday = withClaims[2].claims[1];
  assert.deepEqual(holiday.found, { text: 'Holiday pay multipliers are not applied', evidenceId: 'WL-19' });
  assert.deepEqual(holiday.confirmed, { text: "closed as Won't Do", evidenceId: 'WL-19' });
  assert.deepEqual(withClaims[2].claims[0].found, { text: 'Shows the estimated labor cost', evidenceId: 'WL-17' });
  assert.equal(withClaims[2].claims[0].confirmed, undefined);
  // 19 sentences: 5 with claims, 14 where nothing was extracted (each still gets a row).
  assert.equal(view.sentences.length, 19);
  assert.deepEqual(view.counts, { mistakes: 1, unverified: 0, ok: 0, opinions: 1, noClaims: 14, errors: 0, pending: 3 });
});

test('view: extracting, done, error, and an Error claim result', () => {
  assert.equal(buildCheckView(run(), draft, undefined, new Map()).status, 'extracting');
  assert.equal(buildCheckView(run({ status: 'error', error: 'boom' }), draft, undefined, new Map()).error, 'boom');
  const c = claim('c1', 'Export schedules to CSV in one click');
  const view = buildCheckView(run(), draft, { claims: [c], rejected: 0 }, new Map([['c1', { state: 'final', result: errorResult(c, 'llm-rate-limited', 'the AI service was busy') } as SlotState]]));
  assert.equal(view.status, 'done');
  const row = view.sentences.find((s) => s.claims.length > 0)!;
  assert.equal(row.verdict, 'error');
  assert.match(row.claims[0].reason!, /AI service was busy/);
});

test('every sentence gets a row, and the badges always add up to the sentence count', () => {
  const total = (c: object) => (Object.values(c) as number[]).reduce((a, b) => a + b, 0);
  const sentenceCount = 19; // the demo draft's non-heading sentences
  const fact = claim('c1', 'Export schedules to CSV in one click');
  const opinion = claim('c2', 'Wardloom is the scheduling tool clinic managers love most', 'opinion');
  const mixed = claim('c3', 'teams using Wardloom cut scheduling time by 40%'); // same sentence as the opinion
  const wrong = claim('c4', 'Each location can now schedule up to 500 staff');
  const list = { claims: [fact, opinion, mixed, wrong], rejected: 0 };
  const final = (c: Claim, v: ClaimResult['verdict']): SlotState => ({ state: 'final', result: result(c, v) });

  const states: [string, Map<string, SlotState>][] = [
    ['nothing judged yet', new Map()],
    ['part judged', new Map([['c2', final(opinion, 'Skipped')], ['c4', final(wrong, 'Contradicted')]])],
    ['verifying', new Map([['c4', { state: 'verifying', pending: { claim: wrong, first: pass('500 was tested', 'WL-5'), firstEvidenceIds: [], notes: [] } } as SlotState]])],
    ['all done', new Map([['c1', final(fact, 'Supported')], ['c2', final(opinion, 'Skipped')], ['c3', final(mixed, 'Unverified')], ['c4', final(wrong, 'Contradicted')]])],
    ['an error', new Map([['c1', final(fact, 'Error')], ['c2', final(opinion, 'Skipped')], ['c3', final(mixed, 'Supported')], ['c4', final(wrong, 'Supported')]])],
  ];
  for (const [name, slots] of states) {
    const view = buildCheckView(run(), draft, list, slots);
    assert.equal(view.sentences.length, sentenceCount, name);
    assert.equal(total(view.counts), sentenceCount, `${name}: ${JSON.stringify(view.counts)}`);
  }

  const done = buildCheckView(run(), draft, list, states[3][1]);
  assert.deepEqual(done.counts, { mistakes: 1, unverified: 1, ok: 1, opinions: 0, noClaims: 16, errors: 0, pending: 0 });
  // An opinion sharing a sentence with a fact claim follows the fact (here: Unverified), not "opinion".
  assert.equal(done.sentences.find((s) => s.claims.some((c) => c.id === 'c2'))!.verdict, 'unverified');
  // An opinion-only sentence is "opinion".
  const onlyOpinion = buildCheckView(run(), draft, { claims: [opinion], rejected: 0 }, new Map([['c2', final(opinion, 'Skipped')]]));
  assert.equal(onlyOpinion.sentences.find((s) => s.claims.length)!.verdict, 'opinion');
  assert.equal(onlyOpinion.counts.opinions, 1);
  // While claims are still being extracted there are no rows yet (and nothing to add up).
  assert.equal(buildCheckView(run(), draft, undefined, new Map()).sentences.length, 0);
});

test('diagnostics run only in an explicit DEVELOPMENT environment', async () => {
  const { diagnosticsEnabled } = await import('./diagnostics');
  assert.equal(diagnosticsEnabled('DEVELOPMENT'), true);
  assert.equal(diagnosticsEnabled('development'), true);
  for (const env of ['PRODUCTION', 'production', 'STAGING', '', ' ', undefined, null, 42, {}, 'DEVELOPMENT-ish', 'dev']) {
    assert.equal(diagnosticsEnabled(env), false, String(env));
  }
});

// --- Retention and personal-data reporting -----------------------------------------------------------

test('retention: checks expire after 30 days; malformed dates count as expired', async () => {
  const { isExpired } = await import('./retention');
  const now = Date.parse('2026-12-31T12:00:00Z');
  assert.equal(isExpired({ createdAt: '2026-12-01T12:00:01Z' }, now), false); // 29.99 days
  assert.equal(isExpired({ createdAt: '2026-12-01T11:59:59Z' }, now), true); // just over 30 days
  assert.equal(isExpired({ createdAt: 'not a date' }, now), true);
});

test('retention: a run deletion plan covers every key of the run, run record last, pointers conditional', async () => {
  const { runDeletionPlan } = await import('./retention');
  const r = run({ runId: newRunId(Date.UTC(2026, 10, 1), () => 0.1), snapshotChunks: 2 });
  const slots = [slotKey(r.runId, 'c1'), slotKey(r.runId, 'c2')];
  const plan = runDeletionPlan(r, slots);
  assert.deepEqual(plan.keys, [...slots, claimsKey(r.runId), snapshotKey(r.runId, 0), snapshotKey(r.runId, 1), runKey(r.runId)]);
  assert.deepEqual(plan.pointers, [runIndexKey({ pageId: r.pageId, pageVersion: r.pageVersion, projectKey: r.projectKey, release: r.release }, USER), lastRunKey(r.pageId, USER)]);
  assert.throws(() => runDeletionPlan(run({ accountId: '../x' }), []), /malformed account id/);
});

test('retention: daily counters are kept for 2 days', async () => {
  const { expiredQuotaKeys } = await import('./retention');
  const now = Date.parse('2026-12-10T08:00:00Z');
  const keys = ['2026-12-10', '2026-12-09', '2026-12-08', '2026-12-07', '2026-11-30'].map(quotaKey);
  assert.deepEqual(expiredQuotaKeys([...keys, 'chk:v1:quota:garbage', 'chk:v1:run:x'], now), [quotaKey('2026-12-07'), quotaKey('2026-11-30')]);
});

test('personal data: one report entry per account, dated by its oldest check; closed accounts lose all their checks', async () => {
  const { accountsToReport, runsOfClosedAccounts } = await import('./retention');
  const runs = [
    run({ runId: 'raaaaaa1', accountId: USER, createdAt: '2026-12-05T10:00:00Z' }),
    run({ runId: 'raaaaaa2', accountId: USER, createdAt: '2026-12-01T10:00:00Z' }),
    run({ runId: 'raaaaaa3', accountId: OTHER, createdAt: '2026-12-03T10:00:00Z' }),
    run({ runId: 'raaaaaa4', accountId: 'unknown', createdAt: '2026-12-03T10:00:00Z' }),
  ];
  assert.deepEqual(accountsToReport(runs), [
    { accountId: OTHER, updatedAt: '2026-12-03T10:00:00.000Z' },
    { accountId: USER, updatedAt: '2026-12-01T10:00:00.000Z' },
  ]);
  const doomed = runsOfClosedAccounts(runs, [{ accountId: USER, status: 'closed' }, { accountId: OTHER, status: 'updated' }]);
  assert.deepEqual(doomed.map((r) => r.runId), ['raaaaaa1', 'raaaaaa2']);
});

test('the per-minute token limit (429 FORGE_LLMS_TOKEN_LIMIT_EXCEEDED) waits long enough for the window', async () => {
  // As measured with lans-eval's limit probe on 2026-11-19.
  const limit = Object.assign(new Error('Forge LLM token usage limit exceeded. This tenant (...) has reached its limit of 500000 tokens for model x. Please try again later.'), {
    status: 429,
    code: 'FORGE_LLMS_TOKEN_LIMIT_EXCEEDED',
  });
  const otherRateLimit = Object.assign(new Error('Too Many Requests'), { status: 429, code: 'SOMETHING_ELSE' });
  assert.equal(isTokenLimitError(limit), true);
  assert.equal(isTokenLimitError(Object.assign(new Error('Forge LLM token usage limit exceeded.'), { status: 429 })), true, 'message alone (code missing)');
  assert.equal(isTokenLimitError(otherRateLimit), false);
  assert.equal(isTokenLimitError(Object.assign(new Error('x'), { status: 503, code: 'FORGE_LLMS_TOKEN_LIMIT_EXCEEDED' })), false);
  assert.deepEqual(llmRetryDelays(limit), TOKEN_LIMIT_RETRY_DELAYS_MS);
  assert.deepEqual(llmRetryDelays(otherRateLimit), LLM_RETRY_DELAYS_MS);
  assert.ok(TOKEN_LIMIT_RETRY_DELAYS_MS.reduce((a, b) => a + b) >= 120_000, 'covers more than one 60 s window');
  assert.ok(TOKEN_LIMIT_RETRY_DELAYS_MS.reduce((a, b) => a + b) <= 300_000, 'leaves most of the 600 s worker timeout for the calls');

  // The limit twice, then success: the long delays are used.
  const slept: number[] = [];
  let calls = 0;
  const r = await withRetry(async () => (++calls <= 2 ? Promise.reject(limit) : 'ok'), { delays: llmRetryDelays, isRetryable: isRetryableLlmError, sleep: async (ms) => void slept.push(ms) });
  assert.equal(r, 'ok');
  assert.deepEqual(slept, TOKEN_LIMIT_RETRY_DELAYS_MS.slice(0, 2));
});

// --- The hourly usage quota (2026-12-20) ----------------------------------------------------------------

// Error shapes as @forge/llm throws them (status + code from the JSON body; see mylans retry.test.ts).
const llmError = (status: number, code?: string, message = 'Too Many Requests') => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const QUOTA = llmError(429, 'FORGE_LLMS_USAGE_QUOTA_EXCEEDED', 'Forge LLM usage quota exceeded for this app. Try again after the next hour.');
const TOKENS = llmError(429, 'FORGE_LLMS_TOKEN_LIMIT_EXCEEDED', 'Forge LLM token usage limit exceeded.');
const REQUESTS = llmError(429, 'RATE_LIMIT_EXCEEDED');

test('the three kinds of 429 are told apart: hourly quota, per-minute tokens, per-minute requests', () => {
  assert.deepEqual([isUsageQuotaError(QUOTA), isTokenLimitError(QUOTA), isRequestLimitError(QUOTA)], [true, false, false]);
  assert.deepEqual([isUsageQuotaError(TOKENS), isTokenLimitError(TOKENS), isRequestLimitError(TOKENS)], [false, true, false]);
  assert.deepEqual([isUsageQuotaError(REQUESTS), isTokenLimitError(REQUESTS), isRequestLimitError(REQUESTS)], [false, false, true]);
  assert.equal(isUsageQuotaError(llmError(429, undefined, 'Hourly usage quota exceeded')), true, 'message alone (code missing)');
  assert.equal(isUsageQuotaError(llmError(503, 'FORGE_LLMS_USAGE_QUOTA_EXCEEDED')), false, 'only a 429');
  assert.equal(isUsageQuotaError(null), false);

  // The quota is never retried; both per-minute limits get the long schedule; other busy errors the short one.
  assert.equal(isRetryableLlmError(QUOTA), false);
  assert.equal(isRetryableLlmError(TOKENS), true);
  assert.equal(isRetryableLlmError(REQUESTS), true);
  assert.deepEqual(llmRetryDelays(TOKENS), TOKEN_LIMIT_RETRY_DELAYS_MS);
  assert.deepEqual(llmRetryDelays(REQUESTS), TOKEN_LIMIT_RETRY_DELAYS_MS);
  assert.deepEqual(llmRetryDelays(llmError(429)), LLM_RETRY_DELAYS_MS);
  assert.deepEqual(llmRetryDelays(llmError(529)), LLM_RETRY_DELAYS_MS);
});

test('the hourly quota is not retried: one call, no wait, the original error', async () => {
  let calls = 0;
  const slept: number[] = [];
  const retried: number[] = [];
  await assert.rejects(
    withRetry(async () => { calls++; throw QUOTA; }, { delays: llmRetryDelays, isRetryable: isRetryableLlmError, sleep: async (ms) => void slept.push(ms), onRetry: (_e, n) => void retried.push(n) }),
    (e) => e === QUOTA,
  );
  assert.equal(calls, 1);
  assert.deepEqual(slept, []);
  assert.deepEqual(retried, []);
});

test('onRetry is told about every wait, before it happens', async () => {
  const seen: Array<[number, number]> = [];
  let calls = 0;
  const busy = llmError(503);
  await assert.rejects(
    withRetry(async () => { calls++; throw busy; }, { delays: llmRetryDelays, isRetryable: isRetryableLlmError, sleep: async () => {}, onRetry: (_e, n, ms) => void seen.push([n, ms]) }),
    RetriesExhaustedError,
  );
  assert.equal(calls, 4);
  assert.deepEqual(seen, [[1, 2_000], [2, 5_000], [3, 12_000]]);
});

test('the budget message names the next full hour in UTC, also across midnight', () => {
  assert.equal(nextUtcHourLabel(Date.parse('2026-12-20T12:14:54Z')), '13:00 UTC');
  assert.equal(nextUtcHourLabel(Date.parse('2026-12-20T13:00:00Z')), '14:00 UTC', 'on the hour: the hour after');
  assert.equal(nextUtcHourLabel(Date.parse('2026-12-20T23:59:59Z')), '00:00 UTC');
  assert.equal(nextUtcHourLabel(Date.parse('2026-12-21T00:30:00Z')), '01:00 UTC');
  assert.equal(nextUtcHourLabel(Date.parse('2026-12-20T09:05:00-05:00')), '15:00 UTC', 'other time zones: still UTC');
  assert.equal(usageQuotaMessage(Date.parse('2026-12-20T12:14:54Z')), "the app's shared hourly AI budget is used up. Use Re-check after 13:00 UTC.");
});

test('llmFailure: quota (also after retries) -> llm-quota; retries used up -> llm-busy; anything else -> not an LLM failure', () => {
  const now = Date.parse('2026-12-20T12:14:54Z');
  assert.deepEqual(llmFailure(QUOTA, now), { code: 'llm-quota', message: usageQuotaMessage(now) });
  assert.deepEqual(llmFailure(new RetriesExhaustedError('x', 4, QUOTA), now), { code: 'llm-quota', message: usageQuotaMessage(now) });
  assert.deepEqual(llmFailure(new RetriesExhaustedError('x', 4, llmError(503)), now), { code: 'llm-busy', message: LLM_BUSY_MESSAGE });
  assert.equal(llmFailure(new Error('boom'), now), undefined);
  assert.equal(llmFailure(llmError(400), now), undefined);
});

test('llmErrorInfo logs status and code only: never the message, never a code that is not code-shaped', () => {
  assert.deepEqual(llmErrorInfo(QUOTA), { status: 429, code: 'FORGE_LLMS_USAGE_QUOTA_EXCEEDED' });
  assert.deepEqual(llmErrorInfo(new RetriesExhaustedError('x', 4, TOKENS)), { status: 429, code: 'FORGE_LLMS_TOKEN_LIMIT_EXCEEDED' });
  assert.deepEqual(llmErrorInfo(Object.assign(new Error('secret page text'), { status: 502, code: 'Each location can now schedule up to 500 staff' })), { status: 502 });
  assert.deepEqual(llmErrorInfo(new Error('secret page text')), {});
  assert.deepEqual(llmErrorInfo(null), {});
  assert.doesNotMatch(JSON.stringify(llmErrorInfo(QUOTA)), /quota exceeded for this app/);
});

test('view: rows that finished keep their results; only the failed rows show the budget message', () => {
  const now = Date.parse('2026-12-20T12:14:54Z');
  const ok = claim('c1', 'Export schedules to CSV in one click');
  const unverified = claim('c2', 'The labor cost estimate now appears right in the schedule view');
  const failed = claim('c3', 'Each location can now schedule up to 500 staff');
  const failure = llmFailure(QUOTA, now)!;
  const slots = new Map<string, SlotState>([
    ['c1', { state: 'final', result: result(ok, 'Supported') }],
    ['c2', { state: 'final', result: result(unverified, 'Unverified') }],
    ['c3', { state: 'final', result: errorResult(failed, failure.code, failure.message) }],
  ]);
  const view = buildCheckView(run(), draft, { claims: [ok, unverified, failed], rejected: 0 }, slots);
  assert.equal(view.status, 'done');
  assert.equal(view.counts.ok, 1);
  assert.equal(view.counts.unverified, 1);
  assert.equal(view.counts.errors, 1);
  const rowOf = (c: Claim) => view.sentences.find((s) => s.claims.some((x) => x.id === c.id))!;
  assert.equal(rowOf(ok).verdict, 'OK');
  assert.equal(rowOf(unverified).verdict, 'unverified');
  assert.equal(rowOf(failed).verdict, 'error');
  assert.equal(rowOf(failed).claims[0].reason, "This claim could not be checked: the app's shared hourly AI budget is used up. Use Re-check after 13:00 UTC.");
  for (const c of [ok, unverified]) assert.doesNotMatch(JSON.stringify(rowOf(c)), /budget/, `${c.id} row`);
});
