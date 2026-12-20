// Read one release's evidence from a live site and map it to engine inputs.
// The HTTP call is injected (`Requester`): the Forge app passes api.asUser() calls, local scripts a
// basic-auth fetch. Paths are built here with encodeURIComponent, so the Forge side can wrap them
// with assumeTrustedRoute.

import type { ConfluencePageInput, JiraHistory, JiraIssueInput, JiraVersionInput, ReleaseInput } from '@lans/engine';
import { adfToText, storageToText } from './text';
import { pageIdFromRemoteLink, type RemoteLinkJson } from './links';

export interface RequesterResponse {
  status: number;
  json: unknown;
  /** The Retry-After header of a 429 / 503, in seconds, when the server sent one. */
  retryAfterSeconds?: number;
}

export type Requester = (product: 'jira' | 'confluence', path: string) => Promise<RequesterResponse>;

/** Waits before retrying a 429 "too many requests" (3 retries). */
export const RATE_LIMIT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
/** No single wait is longer than this, whatever Retry-After says: a start must fit Forge's 25 s. */
export const MAX_RATE_LIMIT_WAIT_MS = 4_000;

export interface RateLimitRetryOptions {
  delays?: number[];
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Called before each wait (for logs). */
  onRetry?: (info: { product: 'jira' | 'confluence'; attempt: number; waitMs: number }) => void;
}

/**
 * Wrap a Requester so that HTTP 429 (Jira or Confluence rate limiting) is retried: wait the scheduled delay
 * or the server's Retry-After, whichever is longer, capped at MAX_RATE_LIMIT_WAIT_MS. After the last retry
 * the 429 response is returned as it is (the caller reports it). Every other status passes through at once.
 */
export function withRateLimitRetry(req: Requester, opts: RateLimitRetryOptions = {}): Requester {
  const delays = opts.delays ?? RATE_LIMIT_RETRY_DELAYS_MS;
  const maxWait = opts.maxWaitMs ?? MAX_RATE_LIMIT_WAIT_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return async (product, path) => {
    for (let attempt = 0; ; attempt++) {
      const res = await req(product, path);
      if (res.status !== 429 || attempt >= delays.length) return res;
      const fromServer = res.retryAfterSeconds !== undefined && Number.isFinite(res.retryAfterSeconds) ? res.retryAfterSeconds * 1000 : 0;
      const waitMs = Math.min(maxWait, Math.max(delays[attempt], fromServer));
      opts.onRetry?.({ product, attempt: attempt + 1, waitMs });
      await sleep(waitMs);
    }
  };
}

const enc = encodeURIComponent;

export interface LiveRead {
  release: ReleaseInput;
  pages: ConfluencePageInput[];
  /** Things the reader skipped (e.g. a linked page it could not read). */
  notes: string[];
}

interface IssueJson {
  key: string;
  fields: {
    summary: string;
    description?: unknown;
    issuetype: { name: string };
    status: { name: string; statusCategory: { key: string } };
    resolution: { name: string } | null;
    fixVersions: { name: string }[];
    parent?: { key: string };
  };
  changelog?: { histories: JiraHistory[]; total?: number; maxResults?: number };
}

async function ok<T>(req: Requester, product: 'jira' | 'confluence', path: string): Promise<T> {
  const { status, json } = await req(product, path);
  if (status < 200 || status >= 300) throw new Error(`GET ${path} -> HTTP ${status}: ${JSON.stringify(json).slice(0, 300)}`);
  return json as T;
}

/** JQL for "issues that are, or were, in this release". */
export function releaseJql(projectKey: string, release: string): string {
  const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return `project = ${q(projectKey)} AND (fixVersion = ${q(release)} OR fixVersion WAS ${q(release)}) ORDER BY key ASC`;
}

export interface ReadOptions {
  /** Parallel per-issue and per-page requests (default 8). */
  concurrency?: number;
  /**
   * Stop with ReleaseTooLargeError as soon as the release has more issues than this (counting issues
   * that were moved out of it). Checked while paging the search, BEFORE the per-issue calls, so a huge
   * release costs at most a couple of search calls.
   */
  maxIssues?: number;
  /** Called once at the end with how long each phase took (for logs; the result is unchanged). */
  onTiming?: (t: ReadTimings) => void;
}

/** Milliseconds per phase of readRelease, with the number of calls/items behind each. */
export interface ReadTimings {
  /** Project + versions (in parallel). */
  metaMs: number;
  searchMs: number;
  searchCalls: number;
  issues: number;
  /** Remote links (one call per issue) + long changelogs (extra calls). */
  perIssueMs: number;
  perIssueCalls: number;
  /** Linked pages + their spaces. */
  pagesMs: number;
  pages: number;
  totalMs: number;
}

/** The release has more issues than ReadOptions.maxIssues. `atLeast` is how many were seen before stopping. */
export class ReleaseTooLargeError extends Error {
  constructor(
    readonly atLeast: number,
    readonly limit: number,
  ) {
    super(`The release has more than ${limit} issues (at least ${atLeast}).`);
    this.name = 'ReleaseTooLargeError';
  }
}

/** Map with at most `limit` calls in flight; results keep the input order. */
export async function mapInOrder<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const n = next++;
      out[n] = await fn(items[n]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

export async function readRelease(req: Requester, projectKey: string, release: string, opts: ReadOptions = {}): Promise<LiveRead> {
  const notes: string[] = [];
  const concurrency = opts.concurrency ?? 8;
  const t0 = Date.now();
  const [project, rawVersions] = await Promise.all([
    ok<{ key: string; name: string }>(req, 'jira', `/rest/api/3/project/${enc(projectKey)}`),
    ok<{ name: string; description?: string; releaseDate?: string; released: boolean; id: string }[]>(req, 'jira', `/rest/api/3/project/${enc(projectKey)}/versions`),
  ]);
  const versions = rawVersions.map((v): JiraVersionInput => ({ id: v.id, name: v.name, released: v.released, ...(v.description ? { description: v.description } : {}), ...(v.releaseDate ? { releaseDate: v.releaseDate } : {}) }));

  // Issues (search pages through nextPageToken).
  const fields = 'summary,description,issuetype,status,resolution,fixVersions,parent';
  const raw: IssueJson[] = [];
  let token: string | undefined;
  let searchCalls = 0;
  const t1 = Date.now();
  do {
    const page = await ok<{ issues: IssueJson[]; nextPageToken?: string }>(
      req,
      'jira',
      `/rest/api/3/search/jql?jql=${enc(releaseJql(projectKey, release))}&fields=${enc(fields)}&expand=changelog&maxResults=100${token ? `&nextPageToken=${enc(token)}` : ''}`,
    );
    searchCalls++;
    raw.push(...page.issues);
    if (opts.maxIssues !== undefined && raw.length > opts.maxIssues) throw new ReleaseTooLargeError(raw.length, opts.maxIssues);
    token = page.nextPageToken;
  } while (token);
  const t2 = Date.now();

  const issues: JiraIssueInput[] = [];
  const pageIds = new Map<string, string | undefined>(); // id -> title from the link
  // Per-issue calls (remote links, long changelogs) run in parallel; results are assembled in issue
  // order so the output stays deterministic.
  let perIssueCalls = 0;
  const extras = await mapInOrder(raw, concurrency, async (i) => {
    let histories = i.changelog?.histories ?? [];
    if (i.changelog && (i.changelog.total ?? histories.length) > histories.length) {
      const full = await fullChangelog(req, i.key);
      histories = full.histories;
      perIssueCalls += full.calls;
    }
    perIssueCalls++;
    const links = await ok<RemoteLinkJson[]>(req, 'jira', `/rest/api/3/issue/${enc(i.key)}/remotelink`);
    return { histories, links };
  });
  raw.forEach((i, n) => {
    const { links } = extras[n];
    const histories = minimalHistories(extras[n].histories);
    const remoteLinks: { pageId: string; title?: string }[] = [];
    for (const link of links) {
      const pageId = pageIdFromRemoteLink(link);
      if (!pageId) continue;
      remoteLinks.push({ pageId, ...(link.object?.title ? { title: link.object.title } : {}) });
      if (!pageIds.has(pageId)) pageIds.set(pageId, link.object?.title);
    }
    const description = adfToText(i.fields.description);
    issues.push({
      key: i.key,
      fields: {
        summary: i.fields.summary,
        description: description || null,
        issuetype: { name: i.fields.issuetype.name },
        status: { name: i.fields.status.name, statusCategory: { key: i.fields.status.statusCategory.key } },
        resolution: i.fields.resolution ? { name: i.fields.resolution.name } : null,
        fixVersions: i.fields.fixVersions.map((v) => ({ name: v.name })),
        ...(i.fields.parent ? { parent: { key: i.fields.parent.key } } : {}),
      },
      ...(histories.length ? { changelog: { histories } } : {}),
      ...(remoteLinks.length ? { remoteLinks } : {}),
    });
  });

  const t3 = Date.now();

  // Linked pages (as the user: a page they can't read is skipped, and gatherEvidence warns about it).
  // Pages are read in parallel, then each distinct space once; results and notes keep link order.
  type PageJson = { id: string; title: string; spaceId?: string; body?: { storage?: { value?: string } } };
  const linked = [...pageIds];
  const pageResults = await mapInOrder(linked, concurrency, ([id]) => req('confluence', `/wiki/api/v2/pages/${enc(id)}?body-format=storage`));
  const readable = (r: { status: number }) => r.status >= 200 && r.status < 300;
  const spaceIds = [...new Set(pageResults.filter(readable).map((r) => (r.json as PageJson).spaceId).filter((sid): sid is string => !!sid))];
  const spaceResults = await mapInOrder(spaceIds, concurrency, (sid) => req('confluence', `/wiki/api/v2/spaces/${enc(sid)}`));
  const spaceKeys = new Map<string, string>();
  spaceIds.forEach((sid, n) => {
    if (spaceResults[n].status === 200) spaceKeys.set(sid, (spaceResults[n].json as { key: string }).key);
  });
  const pages: ConfluencePageInput[] = [];
  linked.forEach(([id, linkTitle], n) => {
    const res = pageResults[n];
    if (!readable(res)) {
      notes.push(`Page ${id}${linkTitle ? ` ("${linkTitle}")` : ''} could not be read (HTTP ${res.status}).`);
      return;
    }
    const p = res.json as PageJson;
    const spaceKey = p.spaceId ? spaceKeys.get(p.spaceId) : undefined;
    pages.push({ id: p.id, title: p.title, ...(spaceKey ? { spaceKey } : {}), body: storageToText(p.body?.storage?.value ?? '') });
  });
  const t4 = Date.now();
  opts.onTiming?.({ metaMs: t1 - t0, searchMs: t2 - t1, searchCalls, issues: raw.length, perIssueMs: t3 - t2, perIssueCalls, pagesMs: t4 - t3, pages: linked.length, totalMs: t4 - t0 });

  return { release: { project: { key: project.key, name: project.name }, versions, release, issues }, pages, notes };
}

async function fullChangelog(req: Requester, key: string): Promise<{ histories: JiraHistory[]; calls: number }> {
  const all: JiraHistory[] = [];
  let calls = 0;
  for (let startAt = 0; ; ) {
    const page = await ok<{ values: JiraHistory[]; isLast?: boolean; total?: number }>(req, 'jira', `/rest/api/3/issue/${enc(key)}/changelog?startAt=${startAt}&maxResults=100`);
    calls++;
    all.push(...page.values);
    if (page.isLast !== false || page.values.length === 0) return { histories: all, calls };
    startAt += page.values.length;
  }
}

export interface LivePage {
  id: string;
  title: string;
  version: number;
  /** Plain text the extractor reads (storage format converted). */
  text: string;
}

/** The page being checked, as the user sees it now (current version). */
export async function readPage(req: Requester, pageId: string): Promise<LivePage> {
  const p = await ok<{ id: string; title: string; version: { number: number }; body?: { storage?: { value?: string } } }>(
    req,
    'confluence',
    `/wiki/api/v2/pages/${enc(pageId)}?body-format=storage`,
  );
  return { id: p.id, title: p.title, version: p.version.number, text: storageToText(p.body?.storage?.value ?? '') };
}

const FIX_VERSION_FIELDS = new Set(['fixversions', 'fix version', 'fix version/s']);

/**
 * Data minimisation: keep only what the engine uses from Jira's change history, i.e. fix-version changes
 * with their date. The author (display name, account id, email address, avatars, time zone) and every
 * other kind of change are dropped, so they never reach stored snapshots or prompts.
 */
export function minimalHistories(histories: JiraHistory[]): JiraHistory[] {
  return histories
    .map((h) => ({
      created: h.created,
      items: h.items
        .filter((it) => FIX_VERSION_FIELDS.has((it.fieldId ?? '').toLowerCase()) || FIX_VERSION_FIELDS.has(it.field.toLowerCase()))
        .map((it) => ({ field: it.field, ...(it.fieldId ? { fieldId: it.fieldId } : {}), fromString: it.fromString, toString: it.toString })),
    }))
    .filter((h) => h.items.length > 0);
}
