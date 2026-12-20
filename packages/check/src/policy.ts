// Cost guards and robustness rules (LLM usage is billed to us; judges use the app for a month).

import type { CheckRun, RunModels } from './model';

// --- Reuse ------------------------------------------------------------------------------------------

/** A run that is not finished after this long is considered stuck: a new check may start. */
export const STUCK_AFTER_MS = 15 * 60_000;

export interface ReuseRequest {
  pageVersion: number;
  projectKey: string;
  release: string;
  promptVersion: number;
  /** The models this deployment would use now. */
  models: RunModels;
  /** The user clicked "Re-check". */
  recheck: boolean;
  now: number;
}

/**
 * Reuse the existing run only when it answers exactly the same question the same way: same page version,
 * project and release, prompt version, extraction model and judge model. (The index key already scopes
 * user, page, version and release; this checks them again, so a wrong lookup can never reuse.) Never on
 * re-check, after an error, or when stuck. A run still in progress is reused too: no duplicate checks.
 */
export function canReuse(run: CheckRun | undefined, done: boolean, req: ReuseRequest): boolean {
  if (!run || req.recheck) return false;
  if (run.status === 'error') return false;
  if (run.pageVersion !== req.pageVersion || run.projectKey !== req.projectKey || run.release !== req.release) return false;
  if (run.promptVersion !== req.promptVersion) return false;
  if (!run.models || run.models.extract !== req.models.extract || run.models.judge !== req.models.judge) return false;
  if (!done && req.now - Date.parse(run.createdAt) > STUCK_AFTER_MS) return false;
  return true;
}

// --- Daily quota per site ---------------------------------------------------------------------------

/**
 * New checks per site (installation) per UTC day. Reused results don't count. LLM usage on EVERY site is
 * billed to us (no free allowance) and Forge storage is per installation, so this per-site cap is the cost
 * guard. The default when the environment variable is missing or invalid.
 */
export const DAILY_CHECK_LIMIT = 5;
/** Upper bound accepted from the environment variable (a typo like 2000 must not open the tap). */
export const MAX_DAILY_CHECK_LIMIT = 100;

/**
 * The limit in force, from the LANS_DAILY_CHECK_LIMIT environment variable (set per environment with
 * `forge variables set`, applied by the next `forge deploy`): a whole number 0..100. 0 pauses new checks on
 * every site of that environment. Missing, empty or invalid -> DAILY_CHECK_LIMIT.
 */
export function dailyCheckLimit(raw: string | undefined): number {
  const v = (raw ?? '').trim();
  if (!/^\d{1,3}$/.test(v)) return DAILY_CHECK_LIMIT;
  const n = Number(v);
  return n <= MAX_DAILY_CHECK_LIMIT ? n : DAILY_CHECK_LIMIT;
}

export const utcDayOf = (now: number) => new Date(now).toISOString().slice(0, 10);

/** Today's quota on this site, as the panel shows it. */
export interface QuotaInfo {
  limit: number;
  used: number;
  /** New checks still possible today (never negative). */
  left: number;
  /** One line for the panel, e.g. "This site: 3 of 5 new checks left today." */
  summary: string;
  /** The Re-check confirmation text. */
  recheckText: string;
  /** False when no new check can start (paused, or today's checks are used). */
  canStart: boolean;
}

export function quotaInfo(limit: number, used: number): QuotaInfo {
  const left = Math.max(0, limit - used);
  if (limit === 0) {
    return { limit, used, left, canStart: false, summary: 'New checks are paused on this site for now. Results you already have stay available.', recheckText: 'New checks are paused on this site for now.' };
  }
  return {
    limit,
    used,
    left,
    canStart: left > 0,
    summary: `This site: ${left} of ${limit} new check${limit === 1 ? '' : 's'} left today.`,
    recheckText: left > 0 ? `Runs a new check and uses one of today's ${limit} (${left} left).` : quotaMessage(limit),
  };
}

export function quotaMessage(limit: number): string {
  if (limit === 0) return 'New checks are paused on this site for now. Results you already have stay available.';
  return `This site has used today's ${limit} claim checks. Results you already have stay available; new checks are possible again after midnight UTC.`;
}

// --- Size limits (v1) -----------------------------------------------------------------------------------

/**
 * Most issues a release may have (counting issues that were moved out of it). Reading a release happens in
 * the start call, as the user, and must fit Forge's 25 s resolver limit (55 s for Rovo actions): one
 * remote-link call per issue plus the linked pages. Starting point 150, to be set from the timings measured
 * on WL in development (Week 4 step 2). The reader stops paging as soon as the count passes it.
 */
export const MAX_RELEASE_ISSUES = 150;

/**
 * Most fact claims judged in one check. About $0.065 per claim on a big release (Kafka eval) and $0.025 on
 * the demo, so this bounds one check at about $4, and the daily limit bounds a site's day. Checked right
 * after extraction, before any judge call. Starting point 60 (the demo draft has 26 fact claims).
 */
export const MAX_FACT_CLAIMS = 60;

/**
 * Longest page (characters of converted text) a check accepts. Checked in the start call, BEFORE any LLM
 * call: without it a 40,000-character page (the engine's MAX_PAGE_CHARS) would spend about $1.40 on claim
 * extraction before MAX_FACT_CLAIMS refused it. The demo draft has 1,594 characters (26 fact claims); the
 * Kafka announcement 9,593 (99 claims: extracted for ~$0.33, then refused by the claim limit).
 */
export const MAX_CHECK_PAGE_CHARS = 12_000;

export function pageTooLongMessage(chars: number, limit: number): string {
  return `This page is too long to check (${chars.toLocaleString('en-US')} characters). This version checks pages up to ${limit.toLocaleString('en-US')} characters: check a shorter page, or split this one.`;
}

export function releaseTooLargeMessage(release: string, limit: number): string {
  return `Release "${release}" has more than ${limit} issues (counting issues moved out of it). This version checks releases with up to ${limit} issues.`;
}

export function tooManyClaimsMessage(count: number, limit: number): string {
  return `This page has ${count} claims to check. This version checks up to ${limit} claims per page: check a shorter page, or split this one.`;
}

// --- LLM retries --------------------------------------------------------------------------------------

/** Waits between attempts when the LLM is rate-limited or unavailable (3 retries, about 20 s in total). */
export const LLM_RETRY_DELAYS_MS = [2_000, 5_000, 12_000];

/**
 * HTTP statuses of a Forge LLM call worth retrying: 429 rate limited; 500 / 502 / 503 / 504 server or gateway
 * errors (a 502 with an HTML body was seen on 2026-11-18 while the network was slow); 529 model overloaded.
 * `@forge/llm` throws ForgeLlmAPIError with `status` set to the response status, whatever the body.
 * Anything else (400 bad request, 401/403, a truncated or unparseable reply) is not retried.
 */
export const RETRYABLE_LLM_STATUSES: readonly number[] = [429, 500, 502, 503, 504, 529];

/** Retryable, except the hourly usage quota: retrying cannot help before the next full hour (UTC). */
export const isRetryableLlmError = (e: unknown): boolean =>
  RETRYABLE_LLM_STATUSES.includes(Number((e as { status?: unknown } | null)?.status)) && !isUsageQuotaError(e);

/**
 * The app's hourly usage quota ($1.00 of Forge LLM usage per hour for apps that are not paid Marketplace apps),
 * shared by ALL of the app's environments and installations: HTTP 429, code FORGE_LLMS_USAGE_QUOTA_EXCEEDED,
 * until the next hour starts (UTC). Seen in production on 2026-12-20: three checks in the 12:00 UTC hour
 * (about $1.04) and the third one's remaining claims all failed.
 */
export const USAGE_QUOTA_ERROR_CODE = 'FORGE_LLMS_USAGE_QUOTA_EXCEEDED';
/** The per-site limit of 100 LLM requests per minute: HTTP 429, code RATE_LIMIT_EXCEEDED. */
export const REQUEST_LIMIT_ERROR_CODE = 'RATE_LIMIT_EXCEEDED';

export function isUsageQuotaError(e: unknown): boolean {
  const err = e as { status?: unknown; code?: unknown; message?: unknown } | null;
  if (Number(err?.status) !== 429) return false;
  return err?.code === USAGE_QUOTA_ERROR_CODE || /usage quota/i.test(String(err?.message ?? ''));
}

export function isRequestLimitError(e: unknown): boolean {
  const err = e as { status?: unknown; code?: unknown } | null;
  return Number(err?.status) === 429 && err?.code === REQUEST_LIMIT_ERROR_CODE;
}

/**
 * The per-installation limit of 500k tokens per minute (per model). Measured 2026-11-19 with lans-eval's
 * limit probe: HTTP 429 "Too Many Requests", code FORGE_LLMS_TOKEN_LIMIT_EXCEEDED. The window is about a
 * minute (a retry 18 s after a hit still failed), so the short delays above cannot clear it.
 */
export const TOKEN_LIMIT_ERROR_CODE = 'FORGE_LLMS_TOKEN_LIMIT_EXCEEDED';
/** Waits for the token limit: 15 + 30 + 60 + 60 s = 165 s in all (the check worker's timeout is 600 s). */
export const TOKEN_LIMIT_RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 60_000];

export function isTokenLimitError(e: unknown): boolean {
  const err = e as { status?: unknown; code?: unknown; message?: unknown } | null;
  if (Number(err?.status) !== 429) return false;
  return err?.code === TOKEN_LIMIT_ERROR_CODE || /token usage limit exceeded/i.test(String(err?.message ?? ''));
}

/** The retry delays for an LLM error: the long schedule for the per-minute limits (tokens, requests), the
 *  short one otherwise. */
export const llmRetryDelays = (e: unknown): number[] =>
  isTokenLimitError(e) || isRequestLimitError(e) ? TOKEN_LIMIT_RETRY_DELAYS_MS : LLM_RETRY_DELAYS_MS;

/** Shown on a claim (or a run) that failed because the LLM stayed busy after all retries. */
export const LLM_BUSY_MESSAGE = 'the AI service stayed busy or unavailable after several retries. Use Re-check to try again.';

/** "13:00 UTC": the next full hour after `now`, when the hourly usage quota resets. */
export function nextUtcHourLabel(now: number): string {
  const hour = (new Date(now).getUTCHours() + 1) % 24;
  return `${String(hour).padStart(2, '0')}:00 UTC`;
}

export const usageQuotaMessage = (now: number): string =>
  `the app's shared hourly AI budget is used up. Use Re-check after ${nextUtcHourLabel(now)}.`;

/** How a claim (or run) failure caused by the LLM service is shown, or undefined for any other error
 *  (which the worker treats as an internal error). */
export function llmFailure(e: unknown, now: number): { code: 'llm-quota' | 'llm-busy'; message: string } | undefined {
  const cause = e instanceof RetriesExhaustedError ? e.cause : e;
  if (isUsageQuotaError(cause)) return { code: 'llm-quota', message: usageQuotaMessage(now) };
  if (e instanceof RetriesExhaustedError) return { code: 'llm-busy', message: LLM_BUSY_MESSAGE };
  return undefined;
}

/** What may be logged about an LLM error: the HTTP status and a code-shaped error code. Never the message,
 *  which can echo text from the request. */
export function llmErrorInfo(e: unknown): { status?: number; code?: string } {
  const err = (e instanceof RetriesExhaustedError ? e.cause : e) as { status?: unknown; code?: unknown } | null;
  const status = Number(err?.status);
  const code = typeof err?.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(err.code) ? err.code : undefined;
  return { ...(Number.isInteger(status) && status > 0 ? { status } : {}), ...(code ? { code } : {}) };
}

export class RetriesExhaustedError extends Error {
  constructor(
    message: string,
    readonly attempts: number,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'RetriesExhaustedError';
  }
}

/** Run fn; on a retryable error wait and try again (delays as given, or chosen per error). Other errors
 *  propagate at once. */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: {
    delays: number[] | ((e: unknown) => number[]);
    isRetryable: (e: unknown) => boolean;
    sleep?: (ms: number) => Promise<void>;
    /** Called before each wait (attempt counts from 1), e.g. to log the retry. */
    onRetry?: (e: unknown, attempt: number, waitMs: number) => void;
  },
): Promise<T> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!opts.isRetryable(e)) throw e;
      const delays = typeof opts.delays === 'function' ? opts.delays(e) : opts.delays;
      if (attempt >= delays.length) throw new RetriesExhaustedError(`still rate-limited after ${attempt + 1} attempts`, attempt + 1, e);
      opts.onRetry?.(e, attempt + 1, delays[attempt]);
      await sleep(delays[attempt]);
    }
  }
}

// --- Snapshot chunking ----------------------------------------------------------------------------------

/** Characters per stored chunk: well under the 240 KiB value limit even for multi-byte text. */
export const SNAPSHOT_CHUNK_CHARS = 50_000; // x4 bytes worst case = 200 KB < 240 KiB
/** Snapshot chunks written at the same time (modest, so app storage is not flooded). */
export const SNAPSHOT_WRITE_CONCURRENCY = 4;

export function chunkString(s: string, size = SNAPSHOT_CHUNK_CHARS): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out.length ? out : [''];
}
