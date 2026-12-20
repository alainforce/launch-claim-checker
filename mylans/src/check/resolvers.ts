// Panel resolvers for claim checks. They run as the user (asUser), so ALL Jira / Confluence reading
// happens here or in ./service.ts (the start path shared with later surfaces): async workers cannot call
// the products as the user.
//
// Identity rule: the account id and the page id always come from the invocation context, never from
// the payload. A runId in the payload is only accepted if that run belongs to this user and page.

import { getAppContext } from '@forge/api';
import type Resolver from '@forge/resolver';
import { accountIdFromContext, diagnosticsEnabled, type CheckRun, type CheckView, type ContextAccountId, type QuotaInfo } from '@lans/check';
import { getClaims, getLastRun, getRun, listSlots } from './store';
import { asUserRequester, listProjects, listReleases, measureRead, quotaStatus, startCheck as startCheckAs, UserError, viewOf, type EvidenceLabel, type ReadMeasurement, type StartResponse } from './service';

export type { EvidenceLabel, StartResponse } from './service';

interface Ctx {
  accountId?: string;
  extension?: { content?: { id?: string | number } };
}

function pageIdFromContext(context: Ctx): string {
  const id = String(context?.extension?.content?.id ?? '');
  if (!/^\d+$/.test(id)) throw new UserError('Open this panel from a Confluence page.');
  return id;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// --- Start ------------------------------------------------------------------------------------------

export interface StartPayload {
  projectKey?: string;
  release?: string;
  recheck?: boolean;
}

/** The panel's start: who and which page come from the context; project and release from the picker. */
async function startCheck(payload: StartPayload, context: Ctx): Promise<StartResponse> {
  const accountId: ContextAccountId = accountIdFromContext(context);
  const pageId = pageIdFromContext(context);
  return startCheckAs({ accountId, pageId, projectKey: String(payload?.projectKey ?? ''), release: String(payload?.release ?? ''), recheck: !!payload?.recheck });
}

// --- Status -----------------------------------------------------------------------------------------

export interface StatusPayload {
  runId?: string;
  /** Also read the page's current version (on open; not on every poll). */
  withPageVersion?: boolean;
}

export type StatusResponse =
  | { none: true }
  | { view: CheckView; evidence: Record<string, EvidenceLabel>; pageTitle: string; currentPageVersion?: number }
  | { error: string };

async function checkStatus(payload: StatusPayload, context: Ctx): Promise<StatusResponse> {
  const accountId = accountIdFromContext(context);
  const pageId = pageIdFromContext(context);
  const runId = payload?.runId ?? (await getLastRun(pageId, accountId));
  if (!runId) return { none: true };
  const run = await getRun(String(runId));
  // A run id from the payload is only honoured for the caller's own run on this page.
  if (!run || run.accountId !== accountId || run.pageId !== pageId) return { none: true };

  const { view, evidence } = await viewOf(run);
  if (view.status === 'done') await logRunForDiagnostics(run, view);
  let currentPageVersion: number | undefined;
  if (payload?.withPageVersion) {
    const r = await asUserRequester('confluence', `/wiki/api/v2/pages/${encodeURIComponent(pageId)}`);
    if (r.status === 200) currentPageVersion = (r.json as { version?: { number?: number } }).version?.number;
  }
  return { view, evidence, pageTitle: run.pageTitle, ...(currentPageVersion ? { currentPageVersion } : {}) };
}

/** DEVELOPMENT ONLY: write a finished run's verdicts to the app logs, so a live run can be scored
 *  locally (app storage can't be read from the CLI). Never in staging or production: it logs page text. */
const logged = new Set<string>();
async function logRunForDiagnostics(run: CheckRun, view: CheckView): Promise<void> {
  if (!diagnosticsEnabled(getAppContext()?.environmentType) || logged.has(run.runId)) return;
  logged.add(run.runId);
  const list = await getClaims(run.runId);
  const slots = await listSlots(run.runId);
  for (const c of list?.claims ?? []) {
    const slot = slots.get(c.id);
    const r = slot?.state === 'final' ? slot.result : undefined;
    console.log(`diag claim ${JSON.stringify({ runId: run.runId, id: c.id, start: c.start, type: c.type, quote: c.quote, text: c.text, verdict: r?.verdict ?? slot?.state, first: r?.firstPass?.verdict ?? null, second: r?.secondCheck?.verdict ?? null, citations: r?.citations ?? [] })}`);
  }
  for (const s of view.sentences) console.log(`diag sentence ${JSON.stringify({ runId: run.runId, index: s.index, verdict: s.verdict, claims: s.claims.map((c) => c.id), text: s.text })}`);
  console.log(`diag summary ${JSON.stringify({ runId: run.runId, claims: list?.claims.length ?? 0, sentencesWithClaims: view.sentences.length, outside: view.outside.map((c) => c.id), counts: view.counts })}`);
}

// --- Development only ----------------------------------------------------------------------------------

/** Where the environment type comes from: Forge's app context. Tests pass their own (devtools.test.ts). */
export type EnvironmentTypeSource = () => unknown;
const forgeEnvironmentType: EnvironmentTypeSource = () => getAppContext()?.environmentType;

/**
 * Development tools are hidden twice, both on diagnosticsEnabled(), which is true ONLY for the environment
 * type DEVELOPMENT (production, staging, missing or unexpected values are "not development"):
 * 1. devTools tells the panel whether to show the "Measure read time" button at all;
 * 2. devMeasureRead refuses by itself outside development, even if it is called directly.
 */
const devTools = (environmentType: EnvironmentTypeSource) => async (): Promise<{ enabled: boolean }> => ({ enabled: diagnosticsEnabled(environmentType()) });

/** DEVELOPMENT ONLY: time the start's reads for this page + release, as the user. Stores nothing. */
const devMeasureRead =
  (environmentType: EnvironmentTypeSource) =>
  async (payload: { projectKey?: string; release?: string }, context: Ctx): Promise<ReadMeasurement> => {
    if (!diagnosticsEnabled(environmentType())) throw new UserError('Not available here.');
    accountIdFromContext(context); // a signed-in user only
    return measureRead(pageIdFromContext(context), String(payload?.projectKey ?? ''), String(payload?.release ?? ''));
  };

// --- Registration -----------------------------------------------------------------------------------

/** Resolvers never throw: errors come back as { error } (UI Kit would otherwise spin forever). */
const safe =
  <P, R>(fn: (payload: P, context: Ctx) => Promise<R>) =>
  async ({ payload, context }: { payload: P; context: Ctx }): Promise<R | { error: string }> => {
    try {
      return await fn(payload, context);
    } catch (e) {
      if (!(e instanceof UserError)) console.error('check resolver failed:', message(e));
      return { error: e instanceof UserError ? e.message : `Something went wrong: ${message(e)}` };
    }
  };

export function defineCheckResolvers(resolver: Pick<Resolver, 'define'>, environmentType: EnvironmentTypeSource = forgeEnvironmentType): void {
  resolver.define('startCheck', safe(startCheck) as never);
  resolver.define('checkStatus', safe(checkStatus) as never);
  resolver.define('quotaStatus', safe(async (): Promise<QuotaInfo> => quotaStatus()) as never);
  resolver.define('listProjects', safe(listProjects) as never);
  resolver.define('listReleases', safe(listReleases) as never);
  resolver.define('devTools', safe(devTools(environmentType)) as never);
  resolver.define('devMeasureRead', safe(devMeasureRead(environmentType)) as never);
}
