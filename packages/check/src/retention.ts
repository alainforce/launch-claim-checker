// Data retention and personal-data reporting (privacy policy, Atlassian user privacy guide).
// - A: checks are deleted 30 days after they ran; daily check counters after 2 days.
// - B: the account ids the app stores are reported to Atlassian at least weekly; all checks of an
//      account reported as closed are deleted.
// Pure: decides WHAT to delete or report; mylans' scheduled triggers list and delete the keys.

import type { ContextAccountId } from './account';
import { claimsKey, lastRunKey, quotaKey, runIndexKey, runKey, snapshotKey, type RunScope } from './keys';
import type { CheckRun } from './model';

export const RETENTION_DAYS = 30;
export const QUOTA_KEEP_DAYS = 2;
const DAY_MS = 86_400_000;

/** A check is expired once it is more than RETENTION_DAYS old (by its creation time). A run with an
 *  unreadable creation time is treated as expired: it can't be shown as recent either. */
export function isExpired(run: Pick<CheckRun, 'createdAt'>, now: number, days = RETENTION_DAYS): boolean {
  const created = Date.parse(run.createdAt);
  return !Number.isFinite(created) || now - created > days * DAY_MS;
}

/**
 * The account id stored in a run. It was written from the resolver's invocation context when the run
 * was created (never from a payload), so it may rebuild that run's own per-user keys for deletion.
 */
export function storedAccountId(run: Pick<CheckRun, 'accountId'>): ContextAccountId {
  if (!/^[A-Za-z0-9:_-]{6,128}$/.test(run.accountId)) throw new Error('Stored run has a malformed account id');
  return run.accountId as ContextAccountId;
}

export interface RunDeletionPlan {
  /** Delete in this order; the run record goes LAST, so an interrupted cleanup is picked up next time. */
  keys: string[];
  /** Pointer keys to delete only if they still point to this run (a newer run may have replaced them). */
  pointers: string[];
}

/** Every key of one run. `slotKeys` are the run's claim-result keys as listed from storage. */
export function runDeletionPlan(run: CheckRun, slotKeys: string[]): RunDeletionPlan {
  const accountId = storedAccountId(run);
  const scope: RunScope = { pageId: run.pageId, pageVersion: run.pageVersion, projectKey: run.projectKey, release: run.release };
  const snapshots = Array.from({ length: Math.max(0, run.snapshotChunks) }, (_, n) => snapshotKey(run.runId, n));
  return {
    keys: [...slotKeys, claimsKey(run.runId), ...snapshots, runKey(run.runId)],
    pointers: [runIndexKey(scope, accountId), lastRunKey(run.pageId, accountId)],
  };
}

/** Quota keys (chk:v1:quota:YYYY-MM-DD) older than QUOTA_KEEP_DAYS full days before today (UTC). */
export function expiredQuotaKeys(keys: string[], now: number, keepDays = QUOTA_KEEP_DAYS): string[] {
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  return keys.filter((k) => {
    const m = /:quota:(\d{4}-\d{2}-\d{2})$/.exec(k);
    if (!m || quotaKey(m[1]) !== k) return false;
    return Date.parse(`${m[1]}T00:00:00Z`) < today - keepDays * DAY_MS;
  });
}

export interface ReportedAccount {
  accountId: string;
  /** When the app first stored data for this account that it still holds (the oldest check). */
  updatedAt: string;
}

/** One entry per stored account id, dated by its oldest stored check (Atlassian: report the oldest
 *  time the personal data was retrieved). */
export function accountsToReport(runs: Pick<CheckRun, 'accountId' | 'createdAt'>[]): ReportedAccount[] {
  const oldest = new Map<string, string>();
  for (const r of runs) {
    if (!/^[A-Za-z0-9:_-]{1,128}$/.test(r.accountId) || r.accountId === 'unknown') continue;
    const t = Date.parse(r.createdAt);
    if (!Number.isFinite(t)) continue;
    const iso = new Date(t).toISOString();
    const prev = oldest.get(r.accountId);
    if (!prev || iso < prev) oldest.set(r.accountId, iso);
  }
  return [...oldest].map(([accountId, updatedAt]) => ({ accountId, updatedAt })).sort((a, b) => a.accountId.localeCompare(b.accountId));
}

/** Runs to delete after a personal-data report: every run of an account reported as closed. "updated"
 *  needs no action: the app stores no profile data (name, email, avatar) that could be out of date. */
export function runsOfClosedAccounts<R extends Pick<CheckRun, 'accountId'>>(runs: R[], updates: { accountId: string; status: string }[]): R[] {
  const closed = new Set(updates.filter((u) => u.status === 'closed').map((u) => u.accountId));
  return runs.filter((r) => closed.has(r.accountId));
}
