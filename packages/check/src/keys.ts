// Storage (Forge KVS) keys of a check. Keys may only contain [a-zA-Z0-9:._ -#] and at most 500
// characters, so free text (release names) and account ids are hashed. Every per-user key takes a
// ContextAccountId, which only accountIdFromContext() can produce.

import { createHash } from 'node:crypto';
import type { ContextAccountId } from './account';

export const KEY_PREFIX = 'chk:v1';

export class KeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyError';
  }
}

const hash = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);

function pageIdOf(pageId: string): string {
  if (!/^\d{1,20}$/.test(pageId)) throw new KeyError(`Not a Confluence page id: "${pageId}"`);
  return pageId;
}

const RUN_ID = /^r[0-9a-z]{6,40}$/;
function runIdOf(runId: string): string {
  if (!RUN_ID.test(runId)) throw new KeyError(`Not a run id: "${runId}"`);
  return runId;
}

/** A new run id: "r" + time + randomness, base 36 (sorts by creation time). */
export function newRunId(now: number = Date.now(), random: () => number = Math.random): string {
  const rand = Array.from({ length: 8 }, () => Math.floor(random() * 36).toString(36)).join('');
  return `r${now.toString(36)}${rand}`;
}

export interface RunScope {
  pageId: string;
  pageVersion: number;
  projectKey: string;
  release: string;
}

/** Points to the latest run for one user + page version + release (the reuse lookup). */
export function runIndexKey(scope: RunScope, accountId: ContextAccountId): string {
  if (!Number.isInteger(scope.pageVersion) || scope.pageVersion < 1) throw new KeyError(`Bad page version ${scope.pageVersion}`);
  return `${KEY_PREFIX}:idx:${pageIdOf(scope.pageId)}:${scope.pageVersion}:${hash([scope.projectKey, scope.release, accountId])}`;
}

/** The user's last check on a page (any version / release): what the panel shows on open. */
export function lastRunKey(pageId: string, accountId: ContextAccountId): string {
  return `${KEY_PREFIX}:last:${pageIdOf(pageId)}:${hash([accountId])}`;
}

export const runKey = (runId: string) => `${KEY_PREFIX}:run:${runIdOf(runId)}`;
export const snapshotKey = (runId: string, chunk: number) => `${KEY_PREFIX}:snap:${runIdOf(runId)}:${chunk}`;
export const claimsKey = (runId: string) => `${KEY_PREFIX}:claims:${runIdOf(runId)}`;
/** One key per claim, so parallel workers never write the same value (KVS is last-write-wins). */
export const slotKey = (runId: string, claimId: string) => {
  if (!/^c\d{1,4}$/.test(claimId)) throw new KeyError(`Not a claim id: "${claimId}"`);
  return `${KEY_PREFIX}:slot:${runIdOf(runId)}:${claimId}`;
};
export const slotPrefix = (runId: string) => `${KEY_PREFIX}:slot:${runIdOf(runId)}:`;
export const quotaKey = (utcDay: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(utcDay)) throw new KeyError(`Not a UTC day: "${utcDay}"`);
  return `${KEY_PREFIX}:quota:${utcDay}`;
};

/** True if a key satisfies Forge KVS's format rules (used by tests). */
export const isValidKvsKey = (key: string) => key.length <= 500 && /^(?!\s+$)[a-zA-Z0-9:._\s\-#]+$/.test(key);
