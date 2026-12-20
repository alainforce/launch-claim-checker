// The seed plan: everything the demo loader creates, derived from fixtures/demo, with no network calls.
// The REST layer (mylans) only executes it. Keeping this pure lets us test the hard parts
// (fixVersion history, statuses, key/date mapping, markup) without a site.

import { findKeys, rewriteKeys } from './keys';
import { dateShiftFor, shiftDatesInText, shiftIsoDate, type DateShift } from './dates';
import { textToAdf, textToStorage, type AdfDoc } from './markup';
import type { DemoFixtures } from './fixtures';

/** Written into the project and space descriptions at creation, so a later run can tell our project
 *  and space apart from someone else's with the same key (and never touch theirs). */
export const DEMO_MARKER = 'Fictional demo data created by the Lans demo data loader.';
/** Jira issue property holding the fixture key; set atomically when the issue is created. */
export const ISSUE_PROPERTY = 'lansDemo';
export const PROJECT_TEMPLATE = 'com.pyxis.greenhopper.jira:gh-simplified-scrum-classic';
export const MARKETING_DRAFTS_ID = 'marketing-drafts';

export type LiveStatus = 'To Do' | 'In Progress' | 'Done';

export interface SeedIssue {
  fixtureKey: string;
  issueType: string;
  summary: string;
  description: AdfDoc | null;
  parentFixtureKey?: string;
  /** fixVersions at creation: the state before the first recorded fixVersion change. */
  createFixVersions: string[];
  /** The full fixVersion set after each recorded change, in order (each edit makes a changelog entry). */
  fixVersionMoves: string[][];
  finalFixVersions: string[];
  target: { status: LiveStatus; resolution: 'Done' | "Won't Do" | null };
  linkedPageFixtureIds: string[];
}

export interface SeedVersion {
  name: string;
  description?: string;
  releaseDate?: string;
  released: boolean;
}

export interface SeedPage {
  fixtureId: string;
  title: string;
  /** Plain text before key rewriting (dates already shifted). Rendered by renderPageStorage. */
  text: string;
  parent: 'home' | typeof MARKETING_DRAFTS_ID;
  /** Confluence page status to set ("Rough draft"), if any. */
  contentState?: string;
}

export interface SeedPlan {
  shift: DateShift;
  project: { key: string; name: string; description: string; template: string };
  versions: SeedVersion[];
  /** Creation order: parents (epics) before their children. */
  issues: SeedIssue[];
  space: { key: string; name: string; description: string };
  /** Creation order: parents before children. */
  pages: SeedPage[];
  draftFixtureId: string;
}

export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanError';
  }
}

const FIX_VERSION_FIELDS = new Set(['fixversions', 'fix version', 'fix version/s']);
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

export function buildSeedPlan(fx: DemoFixtures, releaseDate: string): SeedPlan {
  const projectKey = fx.company.jiraProjectKey;
  const release = fx.release.release;
  const releaseVersion = fx.release.versions.find((v) => v.name === release);
  if (!releaseVersion?.releaseDate) throw new PlanError(`Fixture version ${release} has no release date`);
  const shift = dateShiftFor(releaseVersion.releaseDate, releaseDate);
  const dates = (text: string, where: string) => shiftDatesInText(text, shift, where).text;

  const versions: SeedVersion[] = fx.release.versions.map((v) => ({
    name: v.name,
    description: v.description ? dates(v.description, `version ${v.name}`) : undefined,
    releaseDate: v.releaseDate ? shiftIsoDate(v.releaseDate, shift) : undefined,
    released: v.released,
  }));
  const versionNames = new Set(versions.map((v) => v.name));
  const pageIds = new Set(fx.pages.pages.map((p) => p.id));

  const issues: SeedIssue[] = fx.release.issues.map((issue) => {
    const f = issue.fields;
    const where = issue.key;
    // Issues are created before their live keys are known, so their text must not mention keys.
    for (const text of [f.summary, f.description ?? '']) {
      const keys = findKeys(text, projectKey);
      if (keys.length) throw new PlanError(`${where}: summary/description mentions ${keys.join(', ')}; issue text cannot reference other issues`);
    }
    const { createFixVersions, fixVersionMoves } = fixVersionHistory(issue.key, f.fixVersions.map((v) => v.name), issue.changelog?.histories ?? []);
    for (const v of [...createFixVersions, ...fixVersionMoves.flat()]) {
      if (!versionNames.has(v)) throw new PlanError(`${where}: fixVersion ${v} is not a fixture version`);
    }
    for (const link of issue.remoteLinks ?? []) {
      if (!pageIds.has(link.pageId)) throw new PlanError(`${where}: remote link to unknown page ${link.pageId}`);
    }
    return {
      fixtureKey: issue.key,
      issueType: f.issuetype.name,
      summary: dates(f.summary, `${where} summary`),
      description: textToAdf(f.description ? dates(f.description, `${where} description`) : null, `${where} description`),
      parentFixtureKey: f.parent?.key,
      createFixVersions,
      fixVersionMoves,
      finalFixVersions: f.fixVersions.map((v) => v.name),
      target: liveTarget(issue.key, f.status.name, f.resolution?.name ?? null),
      linkedPageFixtureIds: (issue.remoteLinks ?? []).map((l) => l.pageId),
    };
  });

  // Parents before children, otherwise fixture (key) order.
  const byKey = new Map(issues.map((i) => [i.fixtureKey, i]));
  for (const i of issues) {
    if (i.parentFixtureKey && !byKey.has(i.parentFixtureKey)) throw new PlanError(`${i.fixtureKey}: parent ${i.parentFixtureKey} is not in the fixtures`);
    if (i.parentFixtureKey && byKey.get(i.parentFixtureKey)!.parentFixtureKey) throw new PlanError(`${i.fixtureKey}: nested parents are not supported`);
  }
  const ordered = [...issues.filter((i) => !i.parentFixtureKey && issues.some((c) => c.parentFixtureKey === i.fixtureKey)), ...issues.filter((i) => i.parentFixtureKey || !issues.some((c) => c.parentFixtureKey === i.fixtureKey))];

  const decisionPages: SeedPage[] = fx.pages.pages.map((p) => ({
    fixtureId: p.id,
    title: dates(p.title, `page ${p.id} title`),
    text: dates(p.body, `page ${p.id}`),
    parent: 'home',
  }));
  const draft = fx.draft;
  const pages: SeedPage[] = [
    ...decisionPages,
    {
      fixtureId: MARKETING_DRAFTS_ID,
      title: 'Marketing drafts',
      text: 'Customer-facing launch material that is still being written. Check these drafts against what shipped before publishing them.',
      parent: 'home',
    },
    {
      fixtureId: draft.id,
      title: `${dates(draft.title, 'draft title')} (Draft)`,
      text: dates(draft.body, 'draft'),
      parent: MARKETING_DRAFTS_ID,
      contentState: 'Rough draft',
    },
  ];

  return {
    shift,
    project: { key: projectKey, name: fx.company.product, description: `${fx.company.productDescription}\n\n${DEMO_MARKER}`, template: PROJECT_TEMPLATE },
    versions,
    issues: ordered,
    space: { key: fx.company.confluenceSpaceKey, name: fx.company.product, description: `${fx.company.product} product decisions and launch drafts (${fx.company.company}). ${DEMO_MARKER}` },
    pages,
    draftFixtureId: draft.id,
  };
}

/** Storage-format body of a page, with fixture keys rewritten to live keys. */
export function renderPageStorage(plan: SeedPlan, page: SeedPage, keyMap: Readonly<Record<string, string>>): string {
  return textToStorage(rewriteKeys(page.text, plan.project.key, keyMap, `page ${page.fixtureId}`), `page ${page.fixtureId}`);
}

/** Fixture status -> what we can reproduce live. Jira's simplified workflow has To Do / In Progress / Done;
 *  "Won't Do" becomes status Done with resolution Won't Do (the engine reads the status category and the
 *  resolution, so the delivery label is the same). */
function liveTarget(key: string, status: string, resolution: string | null): SeedIssue['target'] {
  const r = resolution?.toLowerCase().replace(/[‘’]/g, "'") ?? null;
  if (status === 'Done' && r === 'done') return { status: 'Done', resolution: 'Done' };
  if (status === "Won't Do" && r === "won't do") return { status: 'Done', resolution: "Won't Do" };
  if ((status === 'To Do' || status === 'In Progress') && r === null) return { status, resolution: null };
  throw new PlanError(`${key}: status "${status}" with resolution "${resolution}" cannot be reproduced`);
}

/** Work out the fixVersions at creation and after each recorded change, by undoing the changelog
 *  from the current state, then replaying it forward as a check. */
function fixVersionHistory(key: string, current: string[], histories: { created: string; items: { field: string; fieldId?: string; fromString: string | null; toString: string | null }[] }[]) {
  const relevant = [...histories]
    .sort((a, b) => a.created.localeCompare(b.created))
    .map((h) => h.items.filter((it) => FIX_VERSION_FIELDS.has((it.fieldId ?? it.field).toLowerCase()) || FIX_VERSION_FIELDS.has(it.field.toLowerCase())))
    .filter((items) => items.length > 0);

  let state = [...current];
  for (const items of [...relevant].reverse()) {
    for (const it of items) {
      if (it.toString) state = state.filter((v) => v !== it.toString);
      if (it.fromString && !state.includes(it.fromString)) state.push(it.fromString);
    }
  }
  const createFixVersions = [...state];

  const fixVersionMoves: string[][] = [];
  for (const items of relevant) {
    for (const it of items) {
      if (it.fromString) {
        if (!state.includes(it.fromString)) throw new PlanError(`${key}: changelog removes ${it.fromString}, which is not set at that point`);
        state = state.filter((v) => v !== it.fromString);
      }
      if (it.toString) state = [...state.filter((v) => v !== it.toString), it.toString];
    }
    fixVersionMoves.push([...state]);
  }
  if (!sameSet(state, current)) throw new PlanError(`${key}: replaying the changelog gives [${state}], not the current [${current}]`);
  return { createFixVersions, fixVersionMoves };
}
