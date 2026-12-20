// Demo data loader: executes the pure seed plan (@lans/demo) against Jira and Confluence, as the user.
//
// How it stays safe to re-run:
// - Every step re-checks the site before acting. Storage only keeps the load day / release date and
//   the final mapping; it is never trusted to say what exists.
// - Issues carry their fixture key in an issue property set atomically at creation, and are found by a
//   direct (strongly consistent) bulk fetch, not by JQL search, which lags behind fresh writes.
// - The WL project and SHIFT space carry DEMO_MARKER in their description. If either exists WITHOUT
//   it, the loader stops before changing anything.
// - Jira configuration is only ever changed on screens owned by WL alone, never on shared ones.
//
// The frontend calls runDemoLoader repeatedly: each call works for at most `budgetMs` (resolvers time out
// at 25 s) and returns the index of the step to continue from.

import { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import {
  buildSeedPlan,
  daysToIso,
  DEMO_MARKER,
  fixtures,
  isoToDays,
  ISSUE_PROPERTY,
  issueNumber,
  MARKETING_DRAFTS_ID,
  releaseDateFor,
  renderPageStorage,
  scanIssueKeys,
  SEED_STEPS,
  utcDay,
  type DemoMapping,
  type SeedPlan,
  type SeedStepId,
} from '@lans/demo';
import { confluence, jira, mapLimit, RestError } from './rest';

const STATE_KEY = 'demo-loader:state';

interface StoredState {
  loadDay: string;
  releaseDate: string;
  mapping?: DemoMapping;
}

/** A deliberate stop with a message for the user (e.g. WL belongs to someone else). Nothing unsafe happened. */
export class StopError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StopError';
  }
}

interface LiveIssue {
  key: string;
  status: string;
  resolution: string | null;
  fixVersions: string[];
  issueTypeId: string;
}

interface LiveProject {
  id: string;
  key: string;
  description: string;
}

interface LiveSpace {
  id: string;
  key: string;
  homepageId: string;
  description: string;
}

interface Ctx {
  accountId: string;
  deadline: number;
  plan: SeedPlan;
  state: StoredState;
  warnings: string[];
  /** Confluence base URL, e.g. https://site.atlassian.net/wiki (from API responses). */
  wikiBase?: string;
}

type StepResult = 'done' | 'partial';

const timeUp = (ctx: Ctx) => Date.now() > ctx.deadline;
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

// --- Inspection -------------------------------------------------------------------------------------

async function getProject(key: string): Promise<LiveProject | null> {
  const { status, json } = await jira.get<{ id: string; key: string; description?: string }>(route`/rest/api/3/project/${key}`, [404]);
  if (status === 404) return null;
  return { id: String(json.id), key: json.key, description: json.description ?? '' };
}

async function requireOwnProject(ctx: Ctx): Promise<LiveProject> {
  const p = await getProject(ctx.plan.project.key);
  if (!p) throw new Error(`Jira project ${ctx.plan.project.key} does not exist yet`);
  if (!p.description.includes(DEMO_MARKER)) throw new StopError(notOursMessage('Jira project', ctx.plan.project.key));
  return p;
}

async function getVersions(projectKey: string): Promise<Map<string, { id: string; releaseDate?: string }>> {
  const { json } = await jira.get<{ id: string; name: string; releaseDate?: string }[]>(route`/rest/api/3/project/${projectKey}/versions`);
  return new Map(json.map((v) => [v.name, { id: v.id, releaseDate: v.releaseDate }]));
}

interface FetchedIssue {
  key: string;
  fields: { status: { name: string }; resolution: { name: string } | null; fixVersions: { name: string }[]; issuetype: { id: string } };
  properties?: Record<string, { fixtureKey?: string }>;
}

/** Highest issue number in the project according to JQL search. Search can lag behind fresh writes,
 *  so this is only a lower bound for the key scan, never the source of truth. */
async function highestIssueNumber(projectKey: string): Promise<number> {
  const jql = `project = "${projectKey}" ORDER BY key DESC`;
  const { json } = await jira.get<{ issues?: { key: string }[] }>(route`/rest/api/3/search/jql?jql=${jql}&maxResults=${'1'}&fields=${'key'}`);
  const key = json.issues?.[0]?.key;
  return key ? (issueNumber(key, projectKey) ?? 0) : 0;
}

/** Demo issues by fixture key, via bulk fetch of WL-1, WL-2, ... (strongly consistent, unlike search).
 *  The scan survives gaps in the keys: see scanIssueKeys. */
async function getLiveIssues(projectKey: string): Promise<Map<string, LiveIssue>> {
  const minUpper = await highestIssueNumber(projectKey);
  const issues = await scanIssueKeys<FetchedIssue>(
    projectKey,
    async (keys) => {
      const { json } = await jira.post<{ issues?: FetchedIssue[] }>(route`/rest/api/3/issue/bulkfetch`, {
        issueIdsOrKeys: keys,
        fields: ['status', 'resolution', 'fixVersions', 'issuetype'],
        properties: [ISSUE_PROPERTY],
      });
      return json.issues ?? [];
    },
    { minUpper },
  );
  const byFixture = new Map<string, LiveIssue>();
  for (const i of issues) {
    const fixtureKey = i.properties?.[ISSUE_PROPERTY]?.fixtureKey;
    if (!fixtureKey) continue;
    const existing = byFixture.get(fixtureKey);
    if (existing) throw new StopError(`Two demo issues claim to be ${fixtureKey}: ${existing.key} and ${i.key}. Please delete one and run again.`);
    byFixture.set(fixtureKey, {
      key: i.key,
      status: i.fields.status.name,
      resolution: i.fields.resolution?.name ?? null,
      fixVersions: i.fields.fixVersions.map((v) => v.name),
      issueTypeId: i.fields.issuetype.id,
    });
  }
  return byFixture;
}

async function getSpace(ctx: Ctx, key: string): Promise<LiveSpace | null> {
  const { json } = await confluence.get<{
    results: { id: string; key: string; homepageId: string; description?: { plain?: { value?: string } } }[];
    _links?: { base?: string };
  }>(route`/wiki/api/v2/spaces?keys=${key}&description-format=plain`);
  if (json._links?.base) ctx.wikiBase = json._links.base;
  const s = json.results[0];
  if (!s) return null;
  return { id: s.id, key: s.key, homepageId: s.homepageId, description: s.description?.plain?.value ?? '' };
}

async function requireOwnSpace(ctx: Ctx): Promise<LiveSpace> {
  const s = await getSpace(ctx, ctx.plan.space.key);
  if (!s) throw new Error(`Confluence space ${ctx.plan.space.key} does not exist yet`);
  if (!s.description.includes(DEMO_MARKER)) throw new StopError(notOursMessage('Confluence space', ctx.plan.space.key));
  return s;
}

async function findPage(ctx: Ctx, spaceId: string, title: string): Promise<string | null> {
  const { json } = await confluence.get<{ results: { id: string }[]; _links?: { base?: string } }>(
    route`/wiki/api/v2/pages?space-id=${spaceId}&title=${title}&status=current`,
  );
  if (json._links?.base) ctx.wikiBase = json._links.base;
  return json.results[0]?.id ?? null;
}

async function livePageIds(ctx: Ctx, space: LiveSpace): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const page of ctx.plan.pages) {
    const id = await findPage(ctx, space.id, page.title);
    if (id) ids[page.fixtureId] = id;
  }
  return ids;
}

function keyMapOf(live: Map<string, LiveIssue>): Record<string, string> {
  return Object.fromEntries([...live].map(([fixtureKey, i]) => [fixtureKey, i.key]));
}

const notOursMessage = (what: string, key: string) =>
  `A ${what} with key ${key} already exists and was not created by the Lans demo loader, so nothing was changed. ` +
  `Rename or remove it (or load the demo into another site) and try again.`;

// --- Screen ownership (for the Won't Do resolution) ----------------------------------------------------

interface OwnedScreen {
  id: string;
  name: string;
  tabs: { id: string; hasResolution: boolean }[];
}

/** The edit screen WL uses for an issue type, if (and only if) it is owned by WL alone. Returns a reason
 *  string instead when the screen is shared or not clearly WL's. */
async function ownedEditScreen(project: LiveProject, issueTypeId: string): Promise<OwnedScreen | { shared: string }> {
  type Paged<T> = { values: T[]; isLast?: boolean };
  const itssForProject = await jira.get<Paged<{ issueTypeScreenScheme: { id: string; name: string }; projectIds: string[] }>>(
    route`/rest/api/3/issuetypescreenscheme/project?projectId=${project.id}`,
  );
  const itss = itssForProject.json.values[0]?.issueTypeScreenScheme;
  if (!itss) return { shared: `no issue type screen scheme found for ${project.key}` };

  const itssProjects = await jira.get<Paged<{ id: string; key: string }>>(route`/rest/api/3/issuetypescreenscheme/${itss.id}/project?maxResults=50`);
  const others = itssProjects.json.values.filter((p) => String(p.id) !== project.id).map((p) => p.key);
  if (others.length) return { shared: `issue type screen scheme "${itss.name}" is also used by ${others.join(', ')}` };

  const mapping = await jira.get<Paged<{ issueTypeId: string; screenSchemeId: string }>>(
    route`/rest/api/3/issuetypescreenscheme/mapping?issueTypeScreenSchemeId=${itss.id}`,
  );
  const ownSchemeIds = new Set(mapping.json.values.map((m) => String(m.screenSchemeId)));
  const entry = mapping.json.values.find((m) => m.issueTypeId === issueTypeId) ?? mapping.json.values.find((m) => m.issueTypeId === 'default');
  if (!entry) return { shared: `no screen scheme mapped for issue type ${issueTypeId}` };

  const allSchemes: { id: number | string; name: string; screens: Record<string, number | string> }[] = [];
  for (let startAt = 0; startAt < 5000; ) {
    const page = await jira.get<Paged<(typeof allSchemes)[number]>>(route`/rest/api/3/screenscheme?startAt=${startAt}&maxResults=50`);
    allSchemes.push(...page.json.values);
    if (page.json.isLast !== false || page.json.values.length === 0) break;
    startAt += page.json.values.length;
  }
  const scheme = allSchemes.find((s) => String(s.id) === String(entry.screenSchemeId));
  if (!scheme) return { shared: `screen scheme ${entry.screenSchemeId} not found` };
  const screenId = String(scheme.screens.edit ?? scheme.screens.default);
  const users = allSchemes.filter((s) => Object.values(s.screens).map(String).includes(screenId));
  const outside = users.filter((s) => !ownSchemeIds.has(String(s.id))).map((s) => `"${s.name}"`);
  if (outside.length) return { shared: `screen ${screenId} is also used by ${outside.join(', ')}` };

  const screen = (await jira.get<Paged<{ id: number; name: string }>>(route`/rest/api/3/screens?id=${screenId}`)).json.values[0];
  if (!screen?.name.startsWith(`${project.key}:`)) return { shared: `screen ${screenId} ("${screen?.name}") is not named as a ${project.key} screen` };

  const tabs = (await jira.get<{ id: number }[]>(route`/rest/api/3/screens/${screenId}/tabs`)).json;
  const withFields = [];
  for (const t of tabs) {
    const fields = (await jira.get<{ id: string }[]>(route`/rest/api/3/screens/${screenId}/tabs/${String(t.id)}/fields`)).json;
    withFields.push({ id: String(t.id), hasResolution: fields.some((f) => f.id === 'resolution') });
  }
  return { id: screenId, name: screen.name, tabs: withFields };
}

async function removeResolutionField(screen: OwnedScreen): Promise<number> {
  let removed = 0;
  for (const tab of screen.tabs.filter((t) => t.hasResolution)) {
    await jira.del(route`/rest/api/3/screens/${screen.id}/tabs/${tab.id}/fields/resolution`);
    removed++;
  }
  return removed;
}

// --- Steps ------------------------------------------------------------------------------------------

const STEPS: Record<SeedStepId, (ctx: Ctx) => Promise<StepResult>> = {
  async preflight(ctx) {
    const p = await getProject(ctx.plan.project.key);
    if (p && !p.description.includes(DEMO_MARKER)) throw new StopError(notOursMessage('Jira project', ctx.plan.project.key));
    const s = await getSpace(ctx, ctx.plan.space.key);
    if (s && !s.description.includes(DEMO_MARKER)) throw new StopError(notOursMessage('Confluence space', ctx.plan.space.key));
    return 'done';
  },

  async project(ctx) {
    if (await getProject(ctx.plan.project.key)) return 'done';
    const { key, name, description, template } = ctx.plan.project;
    const body = { key, name, description, projectTypeKey: 'software', projectTemplateKey: template, leadAccountId: ctx.accountId, assigneeType: 'UNASSIGNED' };
    try {
      await jira.post(route`/rest/api/3/project`, body);
    } catch (e) {
      // Project names are unique per site: retry once with a distinct name if "Wardloom" is taken.
      if (e instanceof RestError && e.status === 400 && /name/i.test(e.body)) {
        await jira.post(route`/rest/api/3/project`, { ...body, name: `${name} (Lans demo)` });
        ctx.warnings.push(`A Jira project named "${name}" already exists, so the demo project is called "${name} (Lans demo)".`);
      } else throw e;
    }
    return 'done';
  },

  async versions(ctx) {
    const project = await requireOwnProject(ctx);
    const existing = await getVersions(project.key);
    for (const v of ctx.plan.versions) {
      if (existing.has(v.name)) continue;
      await jira.post(route`/rest/api/3/version`, {
        projectId: Number(project.id),
        name: v.name,
        ...(v.description ? { description: v.description } : {}),
        ...(v.releaseDate ? { releaseDate: v.releaseDate } : {}),
        released: v.released,
      });
    }
    return 'done';
  },

  async issues(ctx) {
    const project = await requireOwnProject(ctx);
    const versions = await getVersions(project.key);
    const types = (await jira.get<{ issueTypes: { id: string; name: string }[] }>(route`/rest/api/3/issue/createmeta/${project.key}/issuetypes`)).json.issueTypes;
    const typeId = (name: string) => {
      const t = types.find((x) => x.name === name);
      if (!t) throw new Error(`Issue type "${name}" is not available in ${project.key}`);
      return t.id;
    };
    const versionId = (name: string) => {
      const v = versions.get(name);
      if (!v) throw new Error(`Version ${name} is missing in ${project.key}`);
      return v.id;
    };

    let live = await getLiveIssues(project.key);
    while (!timeUp(ctx)) {
      const missing = ctx.plan.issues.filter((i) => !live.has(i.fixtureKey));
      if (missing.length === 0) return 'done';
      // Only issues whose parent already exists; parents come first in the plan.
      const batch = missing.filter((i) => !i.parentFixtureKey || live.has(i.parentFixtureKey)).slice(0, 50);
      if (batch.length === 0) throw new Error(`Cannot create ${missing.map((i) => i.fixtureKey).join(', ')}: parent issues are missing`);
      const { json } = await jira.post<{ errors?: { failedElementNumber: number; elementErrors: unknown }[] }>(route`/rest/api/3/issue/bulk`, {
        issueUpdates: batch.map((i) => ({
          fields: {
            project: { id: project.id },
            issuetype: { id: typeId(i.issueType) },
            summary: i.summary,
            ...(i.description ? { description: i.description } : {}),
            fixVersions: i.createFixVersions.map((n) => ({ id: versionId(n) })),
            ...(i.parentFixtureKey ? { parent: { key: live.get(i.parentFixtureKey)!.key } } : {}),
          },
          properties: [{ key: ISSUE_PROPERTY, value: { fixtureKey: i.fixtureKey } }],
        })),
      });
      if (json.errors?.length) {
        const details = json.errors.map((e) => `${batch[e.failedElementNumber]?.fixtureKey}: ${JSON.stringify(e.elementErrors)}`).join('; ');
        throw new Error(`Some issues could not be created: ${details.slice(0, 600)}`);
      }
      live = await getLiveIssues(project.key);
    }
    return 'partial';
  },

  async fixVersionMoves(ctx) {
    const project = await requireOwnProject(ctx);
    const versions = await getVersions(project.key);
    const live = await getLiveIssues(project.key);
    for (const i of ctx.plan.issues.filter((x) => x.fixVersionMoves.length > 0)) {
      if (timeUp(ctx)) return 'partial';
      const li = live.get(i.fixtureKey);
      if (!li) throw new Error(`${i.fixtureKey} has not been created`);
      const states = [i.createFixVersions, ...i.fixVersionMoves];
      const at = states.findIndex((s) => sameSet(s, li.fixVersions));
      if (at === -1) {
        throw new StopError(`${li.key} has fix versions [${li.fixVersions.join(', ')}], which the demo never sets. Was it edited by hand? Delete the demo project and load again.`);
      }
      for (const move of states.slice(at + 1)) {
        await jira.put(route`/rest/api/3/issue/${li.key}`, { fields: { fixVersions: move.map((n) => ({ id: versions.get(n)!.id })) } });
      }
    }
    return 'done';
  },

  async statuses(ctx) {
    const project = await requireOwnProject(ctx);
    const live = await getLiveIssues(project.key);
    const todo = ctx.plan.issues.filter((i) => live.get(i.fixtureKey)!.status !== i.target.status);
    const { complete } = await mapLimit(
      todo,
      4,
      async (i) => {
        const key = live.get(i.fixtureKey)!.key;
        const { json } = await jira.get<{ transitions: { id: string; to: { name: string } }[] }>(route`/rest/api/3/issue/${key}/transitions`);
        const t = json.transitions.find((x) => x.to.name === i.target.status);
        if (!t) throw new Error(`${key}: no transition to "${i.target.status}" (available: ${json.transitions.map((x) => x.to.name).join(', ')})`);
        await jira.post(route`/rest/api/3/issue/${key}/transitions`, { transition: { id: t.id } });
      },
      () => timeUp(ctx),
    );
    return complete ? 'done' : 'partial';
  },

  async wontDo(ctx) {
    const project = await requireOwnProject(ctx);
    const live = await getLiveIssues(project.key);
    const targets = ctx.plan.issues.filter((i) => i.target.resolution === "Won't Do");
    const issueTypeIds = new Set<string>();

    for (const i of targets) {
      const li = live.get(i.fixtureKey)!;
      issueTypeIds.add(li.issueTypeId);
      if (li.resolution === "Won't Do") continue;
      if (li.status !== 'Done') throw new Error(`${li.key} must be Done before its resolution can be set`);
      const screen = await ownedEditScreen(project, li.issueTypeId);
      if ('shared' in screen) {
        throw new StopError(`To close ${li.key} as Won't Do, the loader must briefly add the Resolution field to ${project.key}'s edit screen, but ${screen.shared}. The loader never changes shared Jira configuration, so it stopped here.`);
      }
      if (!screen.tabs.some((t) => t.hasResolution)) {
        await jira.post(route`/rest/api/3/screens/${screen.id}/tabs/${screen.tabs[0].id}/fields`, { fieldId: 'resolution' });
      }
      await jira.put(route`/rest/api/3/issue/${li.key}`, { fields: { resolution: { name: "Won't Do" } } });
    }

    // Self-healing, on every run: the Resolution field must not stay on WL's own edit screens,
    // even if an earlier run stopped between adding and removing it.
    for (const typeId of issueTypeIds) {
      const screen = await ownedEditScreen(project, typeId);
      if ('shared' in screen) continue; // never touched; nothing to heal
      await removeResolutionField(screen);
    }

    const after = await getLiveIssues(project.key);
    for (const i of targets) {
      const li = after.get(i.fixtureKey)!;
      if (li.resolution !== "Won't Do") throw new Error(`${li.key}: resolution is "${li.resolution}" after setting Won't Do`);
    }
    return 'done';
  },

  async space(ctx) {
    if (await getSpace(ctx, ctx.plan.space.key)) return 'done';
    const { key, name, description } = ctx.plan.space;
    await confluence.post(route`/wiki/rest/api/space`, { key, name, description: { plain: { value: description, representation: 'plain' } } });
    return 'done';
  },

  async pages(ctx) {
    const project = await requireOwnProject(ctx);
    const space = await requireOwnSpace(ctx);
    const keyMap = keyMapOf(await getLiveIssues(project.key));
    const ids: Record<string, string> = {};
    for (const page of ctx.plan.pages) {
      if (timeUp(ctx)) return 'partial';
      const existing = await findPage(ctx, space.id, page.title);
      if (existing) {
        ids[page.fixtureId] = existing;
        continue;
      }
      const parentId = page.parent === 'home' ? space.homepageId : ids[MARKETING_DRAFTS_ID];
      if (!parentId) throw new Error(`Parent page for "${page.title}" is missing`);
      const { json } = await confluence.post<{ id: string }>(route`/wiki/api/v2/pages`, {
        spaceId: space.id,
        status: 'current',
        title: page.title,
        parentId,
        body: { representation: 'storage', value: renderPageStorage(ctx.plan, page, keyMap) },
      });
      ids[page.fixtureId] = json.id;
    }
    return 'done';
  },

  async draftState(ctx) {
    const space = await requireOwnSpace(ctx);
    const draft = ctx.plan.pages.find((p) => p.fixtureId === ctx.plan.draftFixtureId)!;
    if (!draft.contentState) return 'done';
    const id = await findPage(ctx, space.id, draft.title);
    if (!id) throw new Error('The launch draft page is missing');
    const current = await confluence.get<{ contentState?: { name?: string } | null }>(route`/wiki/rest/api/content/${id}/state?status=current`, [404]);
    if (current.json?.contentState?.name === draft.contentState) return 'done';
    const available = await confluence.get<{ spaceContentStates?: { id: number; name: string }[]; customContentStates?: { id: number; name: string }[] }>(
      route`/wiki/rest/api/content/${id}/state/available`,
    );
    const state = [...(available.json.spaceContentStates ?? []), ...(available.json.customContentStates ?? [])].find((s) => s.name === draft.contentState);
    if (!state) {
      ctx.warnings.push(`The page status "${draft.contentState}" is not available in space ${space.key}, so the draft has no status.`);
      return 'done';
    }
    await confluence.put(route`/wiki/rest/api/content/${id}/state?status=current`, { id: state.id });
    return 'done';
  },

  async remoteLinks(ctx) {
    const project = await requireOwnProject(ctx);
    const space = await requireOwnSpace(ctx);
    const live = await getLiveIssues(project.key);
    const pages = await livePageIds(ctx, space);
    if (!ctx.wikiBase) throw new Error('Could not determine the Confluence base URL');
    for (const i of ctx.plan.issues.filter((x) => x.linkedPageFixtureIds.length > 0)) {
      if (timeUp(ctx)) return 'partial';
      const issueKey = live.get(i.fixtureKey)!.key;
      // Skip links that already exist: re-posting one is harmless for the data, but Jira adds a
      // "RemoteWorkItemLink" history entry each time, which clutters the demo issues.
      const existing = new Set(
        (await jira.get<{ globalId?: string }[]>(route`/rest/api/3/issue/${issueKey}/remotelink`)).json.map((l) => l.globalId).filter(Boolean),
      );
      for (const fixturePageId of i.linkedPageFixtureIds) {
        const pageId = pages[fixturePageId];
        if (!pageId) throw new Error(`Page ${fixturePageId} has not been created`);
        if (existing.has(`lans-demo:confluence-page:${pageId}`)) continue;
        const title = ctx.plan.pages.find((p) => p.fixtureId === fixturePageId)!.title;
        // POST with an existing globalId updates that link instead of adding a duplicate.
        await jira.post(route`/rest/api/3/issue/${issueKey}/remotelink`, {
          globalId: `lans-demo:confluence-page:${pageId}`,
          application: { type: 'com.atlassian.confluence', name: 'Confluence' },
          relationship: 'Wiki Page',
          object: { url: `${ctx.wikiBase}/pages/viewpage.action?pageId=${pageId}`, title },
        });
      }
    }
    return 'done';
  },

  async mapping(ctx) {
    const project = await requireOwnProject(ctx);
    const space = await requireOwnSpace(ctx);
    const keys = keyMapOf(await getLiveIssues(project.key));
    const pages = await livePageIds(ctx, space);
    const missingIssues = ctx.plan.issues.filter((i) => !keys[i.fixtureKey]).map((i) => i.fixtureKey);
    const missingPages = ctx.plan.pages.filter((p) => !pages[p.fixtureId]).map((p) => p.fixtureId);
    if (missingIssues.length || missingPages.length) throw new Error(`Mapping incomplete: issues [${missingIssues}] pages [${missingPages}]`);
    const mapping: DemoMapping = {
      formatVersion: 1,
      projectKey: project.key,
      spaceKey: space.key,
      loadDay: ctx.state.loadDay,
      fixtureReleaseDate: ctx.plan.shift.fixtureReleaseDate,
      releaseDate: ctx.plan.shift.releaseDate,
      offsetDays: ctx.plan.shift.offsetDays,
      keys,
      pages,
    };
    ctx.state = { ...ctx.state, mapping };
    await kvs.set(STATE_KEY, ctx.state);
    return 'done';
  },
};

// --- Runner -----------------------------------------------------------------------------------------

/** Load day and release date:
 *  1. our WL project with its 3.0 version: the live release date (what the site shows);
 *  2. our WL project without 3.0 yet (a load stopped between creating the project and its versions):
 *     the stored dates, so the resumed load keeps them;
 *  3. no WL project (first load, or a reload after deleting the demo): today. Stored dates from an
 *     earlier load are never reused here, or a reload would bring back an old release date. */
async function resolveState(projectKey: string, release: string): Promise<StoredState> {
  const stored = (await kvs.get(STATE_KEY)) as StoredState | undefined;
  const project = await getProject(projectKey);
  const ours = !!project?.description.includes(DEMO_MARKER);
  if (ours) {
    const liveRelease = (await getVersions(project!.key)).get(release)?.releaseDate;
    if (liveRelease) {
      const loadDay = stored?.releaseDate === liveRelease ? stored.loadDay : daysToIso(isoToDays(liveRelease) - 14);
      return { ...stored, loadDay, releaseDate: liveRelease };
    }
    if (stored) return stored;
  }
  const loadDay = utcDay(new Date());
  const state = { loadDay, releaseDate: releaseDateFor(loadDay) };
  await kvs.set(STATE_KEY, state);
  return state;
}

export interface StepReport {
  id: SeedStepId;
  label: string;
  status: 'done' | 'pending';
}

export interface LoaderReport {
  steps: StepReport[];
  /** Step index to continue from, or null when finished or stopped. */
  next: number | null;
  done: boolean;
  /** A deliberate stop with an explanation (nothing unsafe happened). */
  stopped?: string;
  error?: string;
  warnings: string[];
  mapping?: DemoMapping;
  links?: { jiraProject?: string; draftPage?: string };
}

function report(from: number, next: number | null, extra: Partial<LoaderReport>): LoaderReport {
  const doneUntil = next ?? (extra.done ? SEED_STEPS.length : from);
  return {
    steps: SEED_STEPS.map((s, i) => ({ id: s.id, label: s.label, status: i < doneUntil ? 'done' : 'pending' })),
    next,
    done: false,
    warnings: [],
    ...extra,
  };
}

export async function runDemoLoader(accountId: string, from: number, budgetMs = 15_000): Promise<LoaderReport> {
  const started = Date.now();
  const warnings: string[] = [];
  let current = Math.max(0, from);
  try {
    const state = await resolveState(fixtures.company.jiraProjectKey, fixtures.release.release);
    const plan = buildSeedPlan(fixtures, state.releaseDate);
    const ctx: Ctx = { accountId, deadline: started + budgetMs, plan, state, warnings };
    for (let i = current; i < SEED_STEPS.length; i++) {
      current = i;
      if (i > from && timeUp(ctx)) return report(from, i, { warnings });
      const result = await STEPS[SEED_STEPS[i].id](ctx);
      if (result === 'partial') return report(from, i, { warnings });
    }
    const m = ctx.state.mapping;
    const site = ctx.wikiBase?.replace(/\/wiki$/, '');
    return report(from, null, {
      done: true,
      warnings,
      mapping: m,
      links: {
        jiraProject: site && m ? `${site}/browse/${m.projectKey}` : undefined,
        draftPage: ctx.wikiBase && m ? `${ctx.wikiBase}/pages/viewpage.action?pageId=${m.pages[plan.draftFixtureId]}` : undefined,
      },
    });
  } catch (e) {
    if (e instanceof StopError) return report(current, null, { stopped: e.message, warnings });
    if (e instanceof RestError && (e.status === 401 || e.status === 403)) {
      console.error('demo loader permission error:', e.message);
      return report(current, null, {
        error: `You don't have permission for this step (${e.method} ${e.path}, HTTP ${e.status}). Loading the demo needs a Jira administrator who can also create Confluence spaces.`,
        warnings,
      });
    }
    const message = e instanceof Error ? e.message : String(e);
    console.error('demo loader failed:', message);
    return report(current, null, { error: message, warnings });
  }
}

/** What is already there, without changing anything (for the page's first render). */
export async function demoStatus(): Promise<{ mapping?: DemoMapping; projectExists: boolean; projectIsOurs: boolean }> {
  const stored = (await kvs.get(STATE_KEY)) as StoredState | undefined;
  const project = await getProject(fixtures.company.jiraProjectKey);
  return { mapping: stored?.mapping, projectExists: !!project, projectIsOurs: !!project?.description.includes(DEMO_MARKER) };
}
