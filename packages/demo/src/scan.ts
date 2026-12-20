// Finding the demo issues by key without JQL search (search lags behind fresh writes, so it can't be
// trusted to say "this issue doesn't exist yet"). The loader fetches WL-1, WL-2, ... in batches.
//
// Keys can have gaps (a partly failed bulk create, issues deleted by hand), so the scan must not stop
// at the first empty stretch. It stops only when BOTH hold:
// - the last `emptyBatchesToStop` batches found nothing (default 2 x 100 keys), and
// - it has scanned past `minUpper`, the highest key number known from elsewhere (the loader passes the
//   highest key that JQL search reports; search may lag, but it only ever raises the bound).

export interface KeyScanOptions {
  batchSize?: number;
  emptyBatchesToStop?: number;
  /** Highest issue number known to exist (e.g. from search). The scan always reaches it. */
  minUpper?: number;
  /** Hard limit, so a broken fetch can't loop forever. */
  maxNumber?: number;
}

export class KeyScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyScanError';
  }
}

/** Issue number of a key like "WL-42" (null if it isn't a key of this project). */
export function issueNumber(key: string, projectKey: string): number | null {
  const m = new RegExp(`^${projectKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`).exec(key);
  return m ? Number(m[1]) : null;
}

/**
 * Fetch `projectKey-1 .. projectKey-N` in batches via `fetchBatch` (which returns only the issues that
 * exist), stopping as described above. Returns every issue found, in scan order.
 */
export async function scanIssueKeys<T extends { key: string }>(
  projectKey: string,
  fetchBatch: (keys: string[]) => Promise<T[]>,
  options: KeyScanOptions = {},
): Promise<T[]> {
  const batchSize = options.batchSize ?? 100;
  const emptyToStop = options.emptyBatchesToStop ?? 2;
  const minUpper = options.minUpper ?? 0;
  const maxNumber = options.maxNumber ?? 5000;
  const found: T[] = [];
  let emptyRun = 0;
  for (let start = 1; ; start += batchSize) {
    const end = start + batchSize - 1;
    if (start > maxNumber) throw new KeyScanError(`Scanned ${projectKey}-1..${projectKey}-${start - 1} without reaching the end; giving up`);
    const keys = Array.from({ length: batchSize }, (_, n) => `${projectKey}-${start + n}`);
    const batch = await fetchBatch(keys);
    found.push(...batch);
    emptyRun = batch.length === 0 ? emptyRun + 1 : 0;
    if (emptyRun >= emptyToStop && end >= minUpper) return found;
  }
}
