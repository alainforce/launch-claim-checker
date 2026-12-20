// Scheduled maintenance (privacy policy):
// - retentionJob (daily): delete checks older than 30 days, and daily counters older than 2 days.
// - privacyReportJob (weekly): report the stored account ids to Atlassian's personal data reporting
//   API; delete every check of an account reported as closed.
// Scheduled triggers run without a user and never call Jira/Confluence; they only touch app storage.
// Logs carry counts only, never page text, results or account ids.

import { getAppContext, privacy } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import {
  accountsToReport,
  diagnosticsEnabled,
  expiredQuotaKeys,
  isExpired,
  KEY_PREFIX,
  RETENTION_DAYS,
  runDeletionPlan,
  runsOfClosedAccounts,
  slotPrefix,
  type CheckRun,
} from '@lans/check';

/** Stop starting new deletions when less than this is left; the next run continues. */
const SAFETY_MS = 30_000;
const timeLeft = () => {
  try {
    return getAppContext().invocationRemainingTimeInMillis();
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

async function listByPrefix<T>(prefix: string): Promise<{ key: string; value: T }[]> {
  const out: { key: string; value: T }[] = [];
  let cursor: string | undefined;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany();
    for (const r of page.results) out.push({ key: r.key, value: r.value as T });
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

const isDevelopment = () => {
  try {
    return diagnosticsEnabled(getAppContext().environmentType);
  } catch {
    return false;
  }
};

/** DEVELOPMENT ONLY: key counts per kind (no values), to see a job's storage effects in the logs. */
async function census(label: string): Promise<void> {
  if (!isDevelopment()) return;
  const counts: Record<string, number> = {};
  for (const kind of ['run', 'snap', 'claims', 'slot', 'idx', 'last', 'quota']) {
    counts[kind] = (await listByPrefix<unknown>(`${KEY_PREFIX}:${kind}:`)).length;
  }
  console.log(`${label} storage (dev census): ${JSON.stringify(counts)}`);
}

/** forge's reportPersonalData rejects with the raw HTTP response on a non-2xx status. Describe any
 *  failure without account ids (masked) and without the request. */
async function describeFailure(e: unknown): Promise<string> {
  const mask = (t: string) => t.replace(/[0-9a-f]{6}:[0-9a-f-]{36}|[0-9a-f]{24}/gi, '<account>').slice(0, 300);
  const resp = e as { status?: number; statusText?: string; text?: () => Promise<string> };
  if (typeof resp?.status === 'number') {
    let body = '';
    try {
      body = resp.text ? await resp.text() : '';
    } catch {
      body = '';
    }
    return `HTTP ${resp.status} ${resp.statusText ?? ''} ${mask(body)}`.trim();
  }
  return mask(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
}

const listRuns = async () => (await listByPrefix<CheckRun>(`${KEY_PREFIX}:run:`)).map((r) => r.value);

/** Delete one check completely. Pointers only if they still point to it; the run record last. */
async function deleteRun(run: CheckRun): Promise<void> {
  const slotKeys = (await listByPrefix<unknown>(slotPrefix(run.runId))).map((r) => r.key);
  const plan = runDeletionPlan(run, slotKeys);
  for (const pointer of plan.pointers) {
    if ((await kvs.get(pointer)) === run.runId) await kvs.delete(pointer);
  }
  for (const key of plan.keys) await kvs.delete(key);
}

export async function retentionJob(): Promise<void> {
  const now = Date.now();
  await census('retention before');
  const days = RETENTION_DAYS;
  const runs = await listRuns();
  const expired = runs.filter((r) => isExpired(r, now, days));
  let deleted = 0;
  for (const run of expired) {
    if (timeLeft() < SAFETY_MS) break;
    try {
      await deleteRun(run);
      deleted++;
    } catch (e) {
      console.error('retention: could not delete a check:', e instanceof Error ? e.message : String(e));
    }
  }
  const quotaKeys = expiredQuotaKeys((await listByPrefix<number>(`${KEY_PREFIX}:quota:`)).map((r) => r.key), now);
  for (const key of quotaKeys) await kvs.delete(key);
  console.log(`retention (${days} days): ${runs.length} checks stored, ${expired.length} expired, ${deleted} deleted; ${quotaKeys.length} old counters deleted`);
  await census('retention after');
}

export async function privacyReportJob(): Promise<void> {
  const runs = await listRuns();
  const accounts = accountsToReport(runs);
  if (accounts.length === 0) {
    console.log('privacy report: no stored account ids');
    return;
  }
  let updates: { accountId: string; status: string }[];
  try {
    updates = await privacy.reportPersonalData(accounts);
  } catch (e) {
    // Nothing is deleted on a failed report; the next weekly run tries again.
    console.error(`privacy report: reporting ${accounts.length} accounts failed: ${await describeFailure(e)}`);
    return;
  }
  const doomed = runsOfClosedAccounts(runs, updates);
  let deleted = 0;
  for (const run of doomed) {
    try {
      await deleteRun(run);
      deleted++;
    } catch (e) {
      console.error('privacy report: could not delete a check:', e instanceof Error ? e.message : String(e));
    }
  }
  const closed = updates.filter((u) => u.status === 'closed').length;
  console.log(`privacy report: ${accounts.length} accounts reported, ${closed} closed, ${updates.length - closed} updated; ${deleted} checks deleted`);
}
