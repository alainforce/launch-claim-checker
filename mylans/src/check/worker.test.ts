// The REAL check worker, run against in-memory storage and a fake LLM. It checks what judges see when the
// app's shared hourly AI budget runs out mid-check (production, 2026-12-20): the claims that finished keep
// their results, only the failed ones get the budget message, nothing is retried in vain, and the logs say
// why without any page text.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Claim, ConfluencePageInput, Llm, PendingContradiction, ReleaseInput } from '@lans/engine';
import { buildCheckView, LLM_BUSY_MESSAGE, type CheckRun, type ClaimList, type SlotState, type Snapshot, type WorkerEvent } from '@lans/check';
import { createWorker } from './checkWorker';

const FIXTURES = join(__dirname, '../../../fixtures/demo');
const load = (f: string) => JSON.parse(readFileSync(join(FIXTURES, f), 'utf8'));
const draft = load('launch-draft.json').body as string;
const snapshot: Snapshot = { pageText: draft, release: load('jira-release.json') as ReleaseInput, pages: load('confluence-pages.json').pages as ConfluencePageInput[] };

const claim = (id: string, quote: string): Claim => {
  const start = draft.indexOf(quote);
  assert.ok(start >= 0, quote);
  return { id, text: quote, quote, start, type: 'fact' };
};
const C1 = claim('c1', 'Export schedules to CSV in one click');
const C2 = claim('c2', 'The labor cost estimate now appears right in the schedule view');
const C3 = claim('c3', 'Each location can now schedule up to 500 staff');

const NOW = Date.parse('2026-12-20T12:14:54Z');
const QUOTA = Object.assign(new Error('Usage quota exceeded for app 8dd1fd07'), { status: 429, code: 'FORGE_LLMS_USAGE_QUOTA_EXCEEDED' });
const BUSY = Object.assign(new Error('Service Unavailable'), { status: 503, code: 'SERVICE_UNAVAILABLE' });
const UNVERIFIED_REPLY = JSON.stringify({ verdict: 'Unverified', confidence: 'low', reason: 'Nothing in the release is about this.', citations: [], excerpt: '' });

function setup(reply: (purpose: string) => string | Error) {
  const run: CheckRun = {
    formatVersion: 1, runId: 'rquota0001', promptVersion: 5, models: { extract: 'claude-sonnet-5', judge: 'claude-sonnet-5' }, accountId: 'abc123:4567-89ab',
    pageId: '4915201', pageVersion: 3, pageTitle: 'Wardloom 3.0 launch', projectKey: 'WL', release: '3.0', createdAt: '2026-12-20T12:14:21Z', status: 'judging', snapshotChunks: 1, notes: [],
  };
  const runs = new Map<string, CheckRun>([[run.runId, run]]);
  const claimLists = new Map<string, ClaimList>([[run.runId, { claims: [C1, C2, C3], rejected: 0 }]]);
  const slots = new Map<string, SlotState>();
  const pushed: WorkerEvent[] = [];
  const calls: string[] = [];
  const logs: string[] = [];
  const slept: number[] = [];
  const line = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  const llm = (): Llm => async (_messages, options) => {
    const purpose = options?.purpose ?? '-';
    calls.push(purpose);
    const r = reply(purpose);
    if (r instanceof Error) throw r;
    return r;
  };
  const handle = createWorker({
    getRun: async (id) => runs.get(id),
    putRun: async (r) => void runs.set(r.runId, r),
    getClaims: async (id) => claimLists.get(id),
    putClaims: async (id, list) => void claimLists.set(id, list),
    getSlot: async (id, c) => slots.get(`${id}/${c}`),
    putSlot: async (id, c, s) => void slots.set(`${id}/${c}`, s),
    getSnapshot: async () => snapshot,
    pushEvents: async (events) => void pushed.push(...events),
    llm,
    now: () => NOW,
    sleep: async (ms) => void slept.push(ms),
    log: { log: line, warn: line, error: line },
  });
  const event = (body: WorkerEvent) => handle({ body } as never);
  const slot = (c: string) => slots.get(`${run.runId}/${c}`);
  const viewSlots = () => new Map([...slots].map(([k, v]) => [k.split('/')[1], v]));
  return { run, runs, claimLists, slots, pushed, calls, logs, slept, event, slot, viewSlots };
}

/** No log line may carry page text, a claim, or the LLM's error message. */
function assertCleanLogs(logs: string[]) {
  for (const l of logs) {
    for (const c of [C1, C2, C3]) assert.ok(!l.includes(c.quote), `claim text in log: ${l}`);
    assert.doesNotMatch(l, /Usage quota exceeded for app|Service Unavailable|Wardloom/, `message or page text in log: ${l}`);
  }
}

test('quota mid-check: finished claims keep their results, only the failed ones get the budget message', async () => {
  // c1 is judged before the budget runs out; c2 and c3 after.
  let judged = 0;
  const t = setup((purpose) => (purpose === 'judge' && ++judged === 1 ? UNVERIFIED_REPLY : QUOTA));
  t.slots.set(`${t.run.runId}/c2`, { state: 'queued' });
  t.slots.set(`${t.run.runId}/c3`, { state: 'queued' });
  for (const c of ['c1', 'c2', 'c3']) await t.event({ kind: 'judge', runId: t.run.runId, claimId: c });

  const first = t.slot('c1');
  assert.equal(first?.state === 'final' && first.result.verdict, 'Unverified', 'c1 keeps its own result');
  for (const c of ['c2', 'c3']) {
    const s = t.slot(c);
    assert.ok(s?.state === 'final');
    assert.equal(s.result.verdict, 'Error');
    assert.equal(s.result.error?.code, 'llm-quota');
    assert.equal(s.result.reason, "This claim could not be checked: the app's shared hourly AI budget is used up. Use Re-check after 13:00 UTC.");
  }
  assert.deepEqual(t.calls, ['judge', 'judge', 'judge'], 'one call per claim: the quota is not retried');
  assert.deepEqual(t.slept, [], 'no waiting in vain');
  assert.equal(t.runs.get(t.run.runId)?.status, 'judging', 'the run itself is not marked as failed');

  // What the panel shows: c1's row is unchanged, the two failed rows say why.
  const view = buildCheckView(t.run, draft, t.claimLists.get(t.run.runId), t.viewSlots());
  assert.equal(view.status, 'done');
  assert.equal(view.counts.unverified, 1);
  assert.equal(view.counts.errors, 2);
  const row = (c: Claim) => view.sentences.find((s) => s.claims.some((x) => x.id === c.id))!;
  assert.doesNotMatch(JSON.stringify(row(C1)), /budget/);
  for (const c of [C2, C3]) assert.match(row(c).claims[0].reason!, /hourly AI budget is used up\. Use Re-check after 13:00 UTC/);

  // The logs say why (status and code), once per failed claim, with no page text.
  const failed = t.logs.filter((l) => l.startsWith('llm failed'));
  assert.equal(failed.length, 2);
  for (const l of failed) assert.match(l, /"kind":"judge".*"result":"llm-quota".*"status":429,"code":"FORGE_LLMS_USAGE_QUOTA_EXCEEDED"/);
  assertCleanLogs(t.logs);
});

test('quota during the second check: the possible conflict is reported as not confirmed, with the budget message', async () => {
  const t = setup(() => QUOTA);
  const pending: PendingContradiction = {
    claim: C3,
    first: { evidenceMode: 'all', evidenceIds: ['WL-131'], citations: ['WL-131'], invalidCitations: [], verdict: 'Contradicted', reason: 'The limit is 200.', excerpt: 'x', excerptMatch: { text: 'x', evidenceId: 'WL-131' } },
    firstEvidenceIds: ['WL-131'],
    notes: [],
  };
  t.slots.set(`${t.run.runId}/c3`, { state: 'verifying', pending });
  await t.event({ kind: 'verify', runId: t.run.runId, claimId: 'c3' });
  const s = t.slot('c3');
  assert.ok(s?.state === 'final');
  assert.equal(s.result.verdict, 'Error');
  assert.equal(s.result.error?.code, 'llm-quota');
  assert.equal(s.result.reason, "This claim could not be checked: the possible conflict could not be confirmed: the app's shared hourly AI budget is used up. Use Re-check after 13:00 UTC.");
  assert.deepEqual(t.calls, ['verify']);
  assert.match(t.logs.join('\n'), /llm failed .*"kind":"verify".*"result":"llm-quota"/);
  assertCleanLogs(t.logs);
});

test('quota during extraction: the run says the budget is used up (and nothing is queued)', async () => {
  const t = setup(() => QUOTA);
  t.claimLists.clear();
  await t.event({ kind: 'extract', runId: t.run.runId });
  const r = t.runs.get(t.run.runId)!;
  assert.equal(r.status, 'error');
  assert.equal(r.error, "The claims could not be extracted: the app's shared hourly AI budget is used up. Use Re-check after 13:00 UTC.");
  assert.deepEqual(t.pushed, []);
  assert.deepEqual(t.slept, []);
  assert.match(t.logs.join('\n'), /llm failed .*"kind":"extract".*"result":"llm-quota".*"code":"FORGE_LLMS_USAGE_QUOTA_EXCEEDED"/);
  assertCleanLogs(t.logs);
});

test('a busy service is still retried (2/5/12 s), each retry is logged, then the claim says the service stayed busy', async () => {
  const t = setup(() => BUSY);
  t.slots.set(`${t.run.runId}/c1`, { state: 'queued' });
  await t.event({ kind: 'judge', runId: t.run.runId, claimId: 'c1' });
  const s = t.slot('c1');
  assert.ok(s?.state === 'final');
  assert.equal(s.result.error?.code, 'llm-busy');
  assert.equal(s.result.reason, `This claim could not be checked: ${LLM_BUSY_MESSAGE}`);
  assert.equal(t.calls.length, 4);
  assert.deepEqual(t.slept, [2_000, 5_000, 12_000]);
  const retries = t.logs.filter((l) => l.startsWith('llm retry'));
  assert.equal(retries.length, 3);
  assert.match(retries[0], /"kind":"judge","runId":"rquota0001","claimId":"c1","attempt":1,"waitMs":2000,"status":503,"code":"SERVICE_UNAVAILABLE"/);
  assert.match(t.logs.join('\n'), /llm failed .*"result":"llm-busy"/);
  assertCleanLogs(t.logs);
});

test('an unreadable model reply ends as Error with a log line naming the code (the unexplained 3.1 row)', async () => {
  const t = setup(() => 'not json at all');
  t.slots.set(`${t.run.runId}/c1`, { state: 'queued' });
  await t.event({ kind: 'judge', runId: t.run.runId, claimId: 'c1' });
  const s = t.slot('c1');
  assert.ok(s?.state === 'final');
  assert.equal(s.result.verdict, 'Error');
  const line = t.logs.find((l) => l.startsWith('claim error'));
  assert.ok(line, 'logged');
  assert.match(line!, /"kind":"judge","runId":"rquota0001","claimId":"c1","code":"[a-z-]+"/);
  assertCleanLogs(t.logs);
});
