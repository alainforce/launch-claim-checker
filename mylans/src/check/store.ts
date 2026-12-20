// Forge KVS access for checks. Key shapes and the data model live in @lans/check (pure, tested);
// this file only reads and writes them.

import { kvs, WhereConditions } from '@forge/kvs';
import { mapInOrder } from '@lans/live';
import {
  chunkString,
  SNAPSHOT_WRITE_CONCURRENCY,
  claimsKey,
  lastRunKey,
  quotaKey,
  runIndexKey,
  runKey,
  slotKey,
  slotPrefix,
  snapshotKey,
  type CheckRun,
  type ClaimList,
  type ContextAccountId,
  type RunScope,
  type SlotState,
  type Snapshot,
} from '@lans/check';

export const getRun = async (runId: string) => (await kvs.get(runKey(runId))) as CheckRun | undefined;
export const putRun = (run: CheckRun) => kvs.set(runKey(run.runId), run);

export async function putSnapshot(runId: string, snapshot: Snapshot): Promise<number> {
  const chunks = chunkString(JSON.stringify(snapshot));
  // A few writes at a time (a big release has ~10-30 chunks). The run record that lists the chunks is
  // written after this returns, so no reader ever sees a half-written snapshot.
  await mapInOrder(chunks.map((chunk, n) => ({ chunk, n })), SNAPSHOT_WRITE_CONCURRENCY, ({ chunk, n }) => kvs.set(snapshotKey(runId, n), chunk));
  return chunks.length;
}

export async function getSnapshot(run: CheckRun): Promise<Snapshot> {
  const parts: string[] = [];
  for (let n = 0; n < run.snapshotChunks; n++) {
    const part = (await kvs.get(snapshotKey(run.runId, n))) as string | undefined;
    if (part === undefined) throw new Error(`Snapshot chunk ${n} of run ${run.runId} is missing`);
    parts.push(part);
  }
  return JSON.parse(parts.join('')) as Snapshot;
}

export const getClaims = async (runId: string) => (await kvs.get(claimsKey(runId))) as ClaimList | undefined;
export const putClaims = (runId: string, list: ClaimList) => kvs.set(claimsKey(runId), list);

export const getSlot = async (runId: string, claimId: string) => (await kvs.get(slotKey(runId, claimId))) as SlotState | undefined;
export const putSlot = (runId: string, claimId: string, slot: SlotState) => kvs.set(slotKey(runId, claimId), slot);

/** All claim slots of a run (one query per 100 slots). */
export async function listSlots(runId: string): Promise<Map<string, SlotState>> {
  const prefix = slotPrefix(runId);
  const out = new Map<string, SlotState>();
  let cursor: string | undefined;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany();
    for (const r of page.results) out.set(r.key.slice(prefix.length), r.value as SlotState);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

export const getIndex = async (scope: RunScope, accountId: ContextAccountId) => (await kvs.get(runIndexKey(scope, accountId))) as string | undefined;
export const putIndex = (scope: RunScope, accountId: ContextAccountId, runId: string) => kvs.set(runIndexKey(scope, accountId), runId);

export const getLastRun = async (pageId: string, accountId: ContextAccountId) => (await kvs.get(lastRunKey(pageId, accountId))) as string | undefined;
export const putLastRun = (pageId: string, accountId: ContextAccountId, runId: string) => kvs.set(lastRunKey(pageId, accountId), runId);

export const getQuota = async (day: string) => ((await kvs.get(quotaKey(day))) as number | undefined) ?? 0;
export const putQuota = (day: string, count: number) => kvs.set(quotaKey(day), count);
