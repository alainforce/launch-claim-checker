// The claim check as a service: ONE start path and ONE results view, shared by every surface that runs as
// the user. Today that is the panel's resolvers (./resolvers.ts); in Week 4 step 3 the Rovo actions (agent
// and MCP tools) call the same functions, so the reuse rule, the daily limit, the size limits and the
// snapshot are identical everywhere.
//
// Callers pass the account id as a ContextAccountId (made only from the invocation context) and a page id
// they took from the invocation context. Reads go through api.asUser(): Jira and Confluence apply the
// user's own permissions. This file never sees a frontend payload directly.

import api, { assumeTrustedRoute } from '@forge/api';
import { gatherEvidence, PROMPT_VERSION } from '@lans/engine';
import { EXTRACT_MODEL, JUDGE_MODEL } from '@lans/forge/models';
import { readPage, readRelease, ReleaseTooLargeError, withRateLimitRetry, type ReadTimings, type Requester } from '@lans/live';
import {
  buildCheckView,
  canReuse,
  dailyCheckLimit,
  MAX_CHECK_PAGE_CHARS,
  MAX_RELEASE_ISSUES,
  pageTooLongMessage,
  newRunId,
  quotaInfo,
  quotaMessage,
  releaseTooLargeMessage,
  utcDayOf,
  type CheckRun,
  type CheckView,
  type ContextAccountId,
  type QuotaInfo,
  type RunScope,
} from '@lans/check';
import { getClaims, getIndex, getLastRun, getQuota, getRun, getSnapshot, listSlots, putIndex, putLastRun, putQuota, putRun, putSnapshot } from './store';
import { pushEvents } from './queue';

/** Parallel Jira / Confluence reads while reading a release (remote links, linked pages). */
export const READ_CONCURRENCY = 16;

/** Paths come from @lans/live, which encodes every parameter, so they are safe to trust as routes. */
const rawAsUserRequester: Requester = async (product, path) => {
  const init = { headers: { Accept: 'application/json' } };
  const res = product === 'jira' ? await api.asUser().requestJira(assumeTrustedRoute(path), init) : await api.asUser().requestConfluence(assumeTrustedRoute(path), init);
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  const retryAfter = Number(res.headers.get('Retry-After'));
  return { status: res.status, json, ...(res.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}) };
};

/** Every read as the user: HTTP 429 (rate limited) is retried a few times, waits capped (see @lans/live). */
export const asUserRequester: Requester = withRateLimitRetry(rawAsUserRequester, {
  onRetry: ({ product, attempt, waitMs }) => console.warn(`rate limited by ${product}: retry ${attempt} after ${waitMs} ms`),
});

/** An error whose message is meant for the user. */
export class UserError extends Error {}

export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,19}$/;
export const PAGE_ID = /^\d+$/;

// --- Start ------------------------------------------------------------------------------------------

export interface StartRequest {
  accountId: ContextAccountId;
  /** From the invocation context (or, for later surfaces, validated and read as the user). */
  pageId: string;
  projectKey: string;
  release: string;
  recheck: boolean;
}

export type StartResponse = { runId: string; reused: boolean } | { quotaReached: string } | { error: string };

/**
 * Start a check, or return the user's earlier run for the same question (cost guard 1), within today's
 * per-site limit (cost guard 2) and the release size limit. Reads the page and the release as the user and
 * stores them as the run's snapshot: async workers cannot read as the user.
 */
export async function startCheck(req: StartRequest): Promise<StartResponse> {
  const { accountId, pageId, projectKey, release } = req;
  if (!PAGE_ID.test(pageId)) throw new UserError('Open this from a Confluence page.');
  if (!PROJECT_KEY.test(projectKey)) throw new UserError('Choose a Jira project.');
  if (!release || release.length > 255) throw new UserError('Choose the release this page is about.');

  const t0 = Date.now();
  const page = await readPage(asUserRequester, pageId);
  if (!page.text.trim()) throw new UserError('This page has no text to check.');
  // Size limit before any LLM call (extraction is the first one, in the worker).
  if (page.text.length > MAX_CHECK_PAGE_CHARS) throw new UserError(pageTooLongMessage(page.text.length, MAX_CHECK_PAGE_CHARS));

  const scope: RunScope = { pageId, pageVersion: page.version, projectKey, release };
  const now = Date.now();

  // Cost guard 1: reuse the user's run for this page version + release, made with the same prompts and
  // models (unless Re-check).
  const models = { extract: EXTRACT_MODEL, judge: JUDGE_MODEL };
  const existingId = await getIndex(scope, accountId);
  const existing = existingId ? await getRun(existingId) : undefined;
  if (existing && existing.accountId === accountId && canReuse(existing, await runDone(existing), { pageVersion: page.version, projectKey, release, promptVersion: PROMPT_VERSION, models, recheck: req.recheck, now })) {
    await putLastRun(pageId, accountId, existing.runId);
    return { runId: existing.runId, reused: true };
  }

  // Cost guard 2: daily limit of new checks per site.
  const day = utcDayOf(now);
  const limit = currentDailyLimit();
  const used = await getQuota(day);
  if (used >= limit) return { quotaReached: quotaMessage(limit) };

  // Read the evidence as the user (workers can't), and keep it with the run. A release over the size
  // limit stops while its issues are being listed, before the costly per-issue calls.
  const t1 = Date.now();
  let timing: ReadTimings | undefined;
  let read;
  try {
    read = await readRelease(asUserRequester, projectKey, release, { concurrency: READ_CONCURRENCY, maxIssues: MAX_RELEASE_ISSUES, onTiming: (t) => (timing = t) });
  } catch (e) {
    if (e instanceof ReleaseTooLargeError) {
      console.log(`check start timing ${JSON.stringify({ outcome: 'release-too-large', atLeast: e.atLeast, limit: e.limit, pageMs: t1 - t0, readMs: Date.now() - t1 })}`);
      throw new UserError(releaseTooLargeMessage(release, e.limit));
    }
    throw e;
  }
  if (!read.release.versions.some((v) => v.name === release)) throw new UserError(`Release "${release}" was not found in ${projectKey}.`);
  const warnings = gatherEvidence(read.release, read.pages).warnings;

  const t2 = Date.now();
  const runId = newRunId(now);
  const snapshotChunks = await putSnapshot(runId, { pageText: page.text, release: read.release, pages: read.pages });
  const run: CheckRun = {
    formatVersion: 1,
    runId,
    promptVersion: PROMPT_VERSION,
    models,
    accountId,
    pageId,
    pageVersion: page.version,
    pageTitle: page.title,
    projectKey,
    release,
    createdAt: new Date(now).toISOString(),
    status: 'extracting',
    snapshotChunks,
    notes: [...read.notes, ...warnings],
  };
  await putRun(run);
  await putIndex(scope, accountId, runId);
  await putLastRun(pageId, accountId, runId);
  await putQuota(day, used + 1);
  await pushEvents([{ kind: 'extract', runId }]);
  // Numbers only (no page text, keys or names): how long each phase of the start took.
  console.log(`check start timing ${JSON.stringify({ outcome: 'started', pageMs: t1 - t0, read: timing, storeMs: Date.now() - t2, snapshotChunks, totalMs: Date.now() - t0 })}`);
  return { runId, reused: false };
}

// --- Daily quota --------------------------------------------------------------------------------------

/** The per-site daily limit for this environment: LANS_DAILY_CHECK_LIMIT (development 20, production 5),
 *  else the DAILY_CHECK_LIMIT constant. A changed variable applies after the next `forge deploy`. */
export const currentDailyLimit = () => dailyCheckLimit(process.env.LANS_DAILY_CHECK_LIMIT);

/** Today's quota on this site, with the texts the panel shows (limit and "left" come from here only). */
export async function quotaStatus(): Promise<QuotaInfo> {
  return quotaInfo(currentDailyLimit(), await getQuota(utcDayOf(Date.now())));
}

// --- Results ----------------------------------------------------------------------------------------

export async function runDone(run: CheckRun): Promise<boolean> {
  const list = await getClaims(run.runId);
  if (!list) return false;
  const slots = await listSlots(run.runId);
  return list.claims.every((c) => slots.get(c.id)?.state === 'final');
}

/** Evidence id -> what a surface shows and links to. */
export interface EvidenceLabel {
  label: string;
  href?: string;
}

/** The sentence-grouped view of a run, plus a label (and link) for every evidence id it can cite. */
export async function viewOf(run: CheckRun): Promise<{ view: CheckView; evidence: Record<string, EvidenceLabel> }> {
  const [snapshot, list, slots] = await Promise.all([getSnapshot(run), getClaims(run.runId), listSlots(run.runId)]);
  const evidence: Record<string, EvidenceLabel> = {};
  for (const v of snapshot.release.versions) evidence[`version:${v.name}`] = { label: `Release ${v.name}${v.releaseDate ? ` (${v.releaseDate})` : ''}` };
  for (const i of snapshot.release.issues) evidence[i.key] = { label: `${i.key} ${i.fields.summary}`, href: `/browse/${encodeURIComponent(i.key)}` };
  for (const p of snapshot.pages) evidence[`page:${p.id}`] = { label: p.title, href: `/wiki/pages/viewpage.action?pageId=${encodeURIComponent(p.id)}` };
  return { view: buildCheckView(run, snapshot.pageText, list, slots), evidence };
}

// --- Pickers ----------------------------------------------------------------------------------------

export async function listProjects(): Promise<{ projects: { key: string; name: string }[] } | { error: string }> {
  const out: { key: string; name: string }[] = [];
  for (let startAt = 0; startAt < 1000; ) {
    const r = await asUserRequester('jira', `/rest/api/3/project/search?orderBy=name&maxResults=100&startAt=${startAt}`);
    if (r.status !== 200) return { error: `Jira returned HTTP ${r.status} when listing projects.` };
    const page = r.json as { values: { key: string; name: string }[]; isLast?: boolean };
    out.push(...page.values.map((p) => ({ key: p.key, name: p.name })));
    if (page.isLast !== false || page.values.length === 0) break;
    startAt += page.values.length;
  }
  return { projects: out };
}

export async function listReleases(payload: { projectKey?: string }): Promise<{ releases: { name: string; released: boolean; releaseDate?: string }[] } | { error: string }> {
  const projectKey = String(payload?.projectKey ?? '');
  if (!PROJECT_KEY.test(projectKey)) return { error: 'Choose a Jira project.' };
  const r = await asUserRequester('jira', `/rest/api/3/project/${encodeURIComponent(projectKey)}/versions`);
  if (r.status !== 200) return { error: `Jira returned HTTP ${r.status} when listing releases.` };
  const versions = (r.json as { name: string; released: boolean; archived?: boolean; releaseDate?: string }[]).filter((v) => !v.archived);
  // Unreleased first (soonest first): drafts are written before the release ships. Then released, newest first.
  const unreleased = versions.filter((v) => !v.released).sort((a, b) => (a.releaseDate ?? '9999').localeCompare(b.releaseDate ?? '9999'));
  const released = versions.filter((v) => v.released).sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? ''));
  return { releases: [...unreleased, ...released].map((v) => ({ name: v.name, released: v.released, ...(v.releaseDate ? { releaseDate: v.releaseDate } : {}) })) };
}

// --- Finding a run, page version, site URL (for the Rovo actions) ---------------------------------------

/** The page's current version, read as the user (undefined if it cannot be read). */
export async function currentPageVersion(pageId: string): Promise<number | undefined> {
  const r = await asUserRequester('confluence', `/wiki/api/v2/pages/${encodeURIComponent(pageId)}`);
  return r.status === 200 ? (r.json as { version?: { number?: number } }).version?.number : undefined;
}

/**
 * The user's check of this page to report on: for a given project + release, the one for the page's
 * CURRENT version (the same index the reuse rule uses); otherwise the user's latest check of the page.
 * Only ever the caller's own run on this page.
 */
export async function findRun(accountId: ContextAccountId, pageId: string, projectKey?: string, release?: string): Promise<CheckRun | undefined> {
  let runId: string | undefined;
  if (projectKey && release) {
    const version = await currentPageVersion(pageId);
    if (version !== undefined) runId = await getIndex({ pageId, pageVersion: version, projectKey, release }, accountId);
  } else {
    runId = await getLastRun(pageId, accountId);
  }
  const run = runId ? await getRun(String(runId)) : undefined;
  return run && run.accountId === accountId && run.pageId === pageId ? run : undefined;
}

/** The site's base URL (e.g. https://example.atlassian.net), from Jira (no scope needed); undefined if unknown. */
export async function siteBaseUrl(): Promise<string | undefined> {
  const r = await asUserRequester('jira', '/rest/api/3/serverInfo');
  const url = r.status === 200 ? (r.json as { baseUrl?: unknown }).baseUrl : undefined;
  return typeof url === 'string' && /^https:\/\//.test(url) ? url.replace(/\/+$/, '') : undefined;
}

// --- Development only: measure the start's reads ------------------------------------------------------

export interface ReadMeasurement {
  pageMs: number;
  pageChars: number;
  /** One full release read per concurrency, no issue limit, nothing stored or queued (no LLM call). */
  runs: { concurrency: number; timing?: ReadTimings; error?: string }[];
}

/**
 * Read the page and the release exactly as startCheck does (as the user), once per concurrency, and return
 * how long each phase took. Stores nothing, queues nothing, uses no quota. The resolver only offers this
 * in DEVELOPMENT (Week 4 step 2: size limits are set from these numbers).
 */
export async function measureRead(pageId: string, projectKey: string, release: string, concurrencies: number[] = [8, READ_CONCURRENCY]): Promise<ReadMeasurement> {
  if (!PAGE_ID.test(pageId)) throw new UserError('Open this from a Confluence page.');
  if (!PROJECT_KEY.test(projectKey)) throw new UserError('Choose a Jira project.');
  if (!release || release.length > 255) throw new UserError('Choose the release this page is about.');
  const t0 = Date.now();
  const page = await readPage(asUserRequester, pageId);
  const out: ReadMeasurement = { pageMs: Date.now() - t0, pageChars: page.text.length, runs: [] };
  for (const concurrency of concurrencies) {
    let timing: ReadTimings | undefined;
    try {
      await readRelease(asUserRequester, projectKey, release, { concurrency, onTiming: (t) => (timing = t) });
      out.runs.push({ concurrency, timing });
    } catch (e) {
      out.runs.push({ concurrency, error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
    }
  }
  console.log(`check read measurement ${JSON.stringify({ pageMs: out.pageMs, pageChars: out.pageChars, runs: out.runs })}`);
  return out;
}
