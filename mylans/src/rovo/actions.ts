// Rovo actions: the agent's (and, in step 4, the MCP tools') way into the SAME claim check as the panel.
// Each action is a plain Forge function: Rovo calls it with (payload, context).
// - payload: the action's inputs as the model filled them in, plus `payload.context` (the Atlassian app the
//   user is in, e.g. the Confluence page). Inputs come from a language model: never trusted for identity.
// - context: the invocation context; the user is `context.principal.accountId` (set by the platform).
//
// Rules shared with the panel (service.ts): reads as the user (asUser), same reuse rule, same per-site daily
// limit, same size limits, same snapshot and workers. Results come from toolResult() (@lans/check): only
// final verdicts, so a Contradicted is shown only after its independent second check.
// An action may run for at most 55 s; a check takes 1.5-2 min, so "start" returns at once and "results"
// waits up to RESULTS_WAIT_MS, then reports progress.

import { getAppContext, NeedsAuthenticationError } from '@forge/api';
import { accountIdFromContext, AccountError, diagnosticsEnabled, pageForAction, toolResult, type ActionProductContext, type ContextAccountId } from '@lans/check';
import { getRun } from '../check/store';
import { currentPageVersion, findRun, listProjects, listReleases, PROJECT_KEY, quotaStatus, runDone, siteBaseUrl, startCheck, UserError, viewOf } from '../check/service';

/** How long "get results" waits for a running check before reporting progress (action limit: 55 s). */
export const RESULTS_WAIT_MS = 20_000;
const POLL_MS = 3_000;

type Payload = Record<string, unknown> & { context?: ActionProductContext };

type ActionError = { status: 'error'; message: string };

const asText = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
/** Project keys are upper-case in Jira; the model may write "wl". */
const projectKeyOf = (v: unknown) => asText(v).toUpperCase();

/**
 * Reading as the user can fail when the user has not yet allowed the app to act for them: Atlassian documents
 * this for MCP tools called from third-party clients (the user needs a consent entry for the app). Forge then
 * throws NeedsAuthenticationError, or Jira/Confluence answer 401.
 */
export const NEEDS_CONSENT_MESSAGE =
  'I could not read Jira or Confluence as you yet. Open any Confluence page, click "Check launch claims" under the page title, allow access if you are asked, then try again.';

/** The message an action returns for an error (never a stack trace, never internal details). */
export function errorMessage(e: unknown): string {
  if (e instanceof UserError || e instanceof AccountError) return e.message;
  if (e instanceof NeedsAuthenticationError || (e instanceof Error && /-> HTTP 401(?!\d)/.test(e.message))) return NEEDS_CONSENT_MESSAGE;
  return 'Something went wrong while talking to Jira or Confluence. Please try again in a moment.';
}

/** Never throw back to Rovo or an MCP client: an error becomes a short message the agent can relay. */
async function answer<T>(name: string, fn: () => Promise<T>): Promise<T | ActionError> {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof UserError || e instanceof AccountError)) console.error(`rovo action ${name} failed:`, e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    return { status: 'error', message: errorMessage(e) };
  }
}

/** DEVELOPMENT ONLY: the SHAPE of what Rovo sends (key names and booleans, no values), to confirm the docs. */
function logShape(name: string, payload: Payload, context: unknown) {
  if (!diagnosticsEnabled(getAppContext()?.environmentType)) return;
  const c = context as { accountId?: unknown; principal?: { accountId?: unknown } } | undefined;
  console.log(
    `rovo action shape ${JSON.stringify({ name, inputs: Object.keys(payload).filter((k) => k !== 'context'), productContext: Object.keys(payload.context ?? {}), confluence: Object.keys(payload.context?.confluence ?? {}), resourceType: payload.context?.confluence?.resourceType ?? null, hasPrincipalAccountId: typeof c?.principal?.accountId === 'string', hasAccountId: typeof c?.accountId === 'string' })}`,
  );
}

/** The user and the page; refuses a page link that points at another site. */
async function who(payload: Payload, context: unknown): Promise<{ accountId: ContextAccountId; pageId: string; siteUrl?: string }> {
  const accountId = accountIdFromContext(context);
  const choice = pageForAction(payload.page, payload.context);
  if ('missing' in choice) throw new UserError(choice.missing);
  const site = await siteBaseUrl();
  if (choice.from === 'input' && choice.siteUrl && site && choice.siteUrl !== site) throw new UserError(`That link is to another site (${choice.siteUrl}). I can only check pages on ${site}.`);
  return { accountId, pageId: choice.pageId, siteUrl: site ?? choice.siteUrl };
}

// --- start-claim-check (TRIGGER) ---------------------------------------------------------------------

export async function startClaimCheck(payload: Payload, context: unknown) {
  logShape('start-claim-check', payload, context);
  return answer('start-claim-check', async () => {
    const { accountId, pageId } = await who(payload, context);
    const projectKey = projectKeyOf(payload.projectKey);
    const release = asText(payload.release);
    if (!PROJECT_KEY.test(projectKey)) throw new UserError('Which Jira project is this page about? I need its key (for example WL). The list-releases action lists them.');
    if (!release) throw new UserError(`Which release of ${projectKey} is this page about? The list-releases action lists them.`);
    const recheck = payload.recheck === true || asText(payload.recheck).toLowerCase() === 'true';

    const r = await startCheck({ accountId, pageId, projectKey, release, recheck });
    if ('error' in r) return { status: 'error' as const, message: r.error };
    if ('quotaReached' in r) return { status: 'limit-reached' as const, message: r.quotaReached };
    const quota = await quotaStatus();
    return r.reused
      ? {
          status: 'reused-earlier-check' as const,
          message: `This version of the page was already checked against ${projectKey} ${release}, so no new check was used. Call get-claim-check-results to show it.`,
          dailyLimit: quota.summary,
        }
      : {
          status: 'started' as const,
          message: `Check started against ${projectKey} ${release}. It usually takes 1.5 to 2 minutes. Call get-claim-check-results now: it waits up to ${RESULTS_WAIT_MS / 1000} seconds, then reports progress.`,
          dailyLimit: quota.summary,
        };
  });
}

// --- get-claim-check-results (GET) -------------------------------------------------------------------

export async function getClaimCheckResults(payload: Payload, context: unknown) {
  logShape('get-claim-check-results', payload, context);
  return answer('get-claim-check-results', async () => {
    const { accountId, pageId, siteUrl } = await who(payload, context);
    const projectKey = projectKeyOf(payload.projectKey);
    const release = asText(payload.release);
    const scoped = PROJECT_KEY.test(projectKey) && !!release;

    let run = await findRun(accountId, pageId, scoped ? projectKey : undefined, scoped ? release : undefined);
    if (!run) {
      return {
        status: 'none' as const,
        message: scoped
          ? `There is no check of the current version of this page against ${projectKey} ${release} yet. Start one with start-claim-check.`
          : 'There is no check of this page yet. Start one with start-claim-check.',
      };
    }
    // Wait (briefly) for a running check; slots are cheap to read, the full view is built once at the end.
    const deadline = Date.now() + RESULTS_WAIT_MS;
    while (run.status !== 'error' && !(await runDone(run)) && Date.now() + POLL_MS < deadline) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      run = (await getRun(run.runId)) ?? run;
    }
    const [{ view, evidence }, version] = await Promise.all([viewOf(run), currentPageVersion(pageId)]);
    const result = toolResult({ view, evidence, pageTitle: run.pageTitle, currentPageVersion: version, siteUrl });
    const next =
      result.status === 'checking'
        ? 'Not finished yet. Tell the user the progress and offer to look again in about 30 seconds.'
        : result.status === 'done'
          ? 'Finished. The panel "Check launch claims" under the page title shows the same result next to the text.'
          : undefined;
    return { ...result, ...(next ? { next } : {}) };
  });
}

// --- list-releases (GET) -----------------------------------------------------------------------------

const MAX_LISTED = 50;

export async function listJiraReleases(payload: Payload, context: unknown) {
  logShape('list-releases', payload, context);
  return answer('list-releases', async () => {
    accountIdFromContext(context); // a signed-in user only; the lists are read as that user
    const projectKey = projectKeyOf(payload.projectKey);
    if (!projectKey) {
      const p = await listProjects();
      if ('error' in p) return { status: 'error' as const, message: p.error };
      return { projects: p.projects.slice(0, MAX_LISTED), ...(p.projects.length > MAX_LISTED ? { more: p.projects.length - MAX_LISTED } : {}) };
    }
    if (!PROJECT_KEY.test(projectKey)) throw new UserError(`"${projectKey}" is not a Jira project key (for example WL).`);
    const r = await listReleases({ projectKey });
    if ('error' in r) return { status: 'error' as const, message: r.error };
    const releases = r.releases.map((v) => ({ name: v.name, state: `${v.released ? 'released' : 'planned'}${v.releaseDate ? ` ${v.releaseDate}` : ''}` }));
    return { project: projectKey, releases: releases.slice(0, MAX_LISTED), ...(releases.length > MAX_LISTED ? { more: releases.length - MAX_LISTED } : {}), note: 'Planned (unreleased) releases come first: drafts are usually about an upcoming release.' };
  });
}
