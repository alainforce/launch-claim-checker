// Step 2 of the pipeline: turn one release's delivery record into citable evidence.
// Pure and deterministic, no LLM: everything here is a fact read from the record, never a guess.

import type { ConfluencePageInput, JiraIssueInput, ReleaseInput } from './inputs';

/** What happened to an issue with respect to the release, decided in code. */
export type Delivery =
  | 'shipped' // in the release, done, resolved as delivered
  | 'wont-do' // in the release, closed WITHOUT delivering (Won't Do, Duplicate, ...)
  | 'not-done' // in the release, not finished (To Do / In Progress)
  | 'descoped'; // was in the release (changelog), is not any more

// No author: who made a change is personal data and never evidence (privacy item C, step 4).
export interface ReleaseChange {
  date: string;
  change: 'removed' | 'added';
  /** For 'removed': where it went (other fixVersions after the change, or none). For 'added': where it came from. */
  otherVersions: string[];
}

export interface IssueEvidence {
  kind: 'issue';
  id: string; // citation id = issue key, e.g. "WL-120"
  summary: string;
  /** At most MAX_DESCRIPTION_CHARS; see descriptionTruncated. */
  description: string;
  /** The description was cut to MAX_DESCRIPTION_CHARS (the prompt marks it "[...shortened]"). */
  descriptionTruncated: boolean;
  issueType: string;
  status: string;
  resolution: string | null;
  delivery: Delivery;
  currentFixVersions: string[];
  /** fixVersion changes into or out of the release, oldest first. */
  releaseChanges: ReleaseChange[];
  parentKey?: string;
  linkedPageIds: string[]; // citation ids, e.g. "page:910012"
}

export interface PageEvidence {
  kind: 'page';
  id: string; // "page:<id>"
  title: string;
  body: string;
  bodyTruncated: boolean;
  linkedIssueKeys: string[];
}

export interface VersionEvidence {
  kind: 'version';
  id: string; // "version:<name>"
  name: string;
  isRelease: boolean; // the release the document is about
  releaseDate?: string;
  released: boolean;
  description?: string;
}

export type EvidenceItem = VersionEvidence | IssueEvidence | PageEvidence;

export interface EvidenceSet {
  project: { key: string; name: string };
  release: string;
  /** Deterministic order: release version, other versions, issues by key, pages by id. */
  items: EvidenceItem[];
  /** Every valid citation id. The judge's citations are checked against this in code. */
  byId: ReadonlyMap<string, EvidenceItem>;
  summary: {
    inRelease: number;
    shipped: string[];
    descoped: string[];
    pulledIn: string[];
    notDelivered: string[]; // wont-do + not-done
  };
  /** Things the user should know (e.g. linked pages we could not read). Never silently dropped. */
  warnings: string[];
}

/** Resolutions that close an issue WITHOUT delivering it. Compared case- and apostrophe-insensitively. */
const NOT_DELIVERED_RESOLUTIONS = ["won't do", "won't fix", 'duplicate', 'cannot reproduce', 'incomplete', 'declined', 'obsolete'];
/** Longest page body / issue description kept as evidence. Real releases (Kafka eval: 375 issues, KIP pages)
 *  made judge prompts 60-90k tokens with no caps; the cut part is marked and the judge prompts say shortened
 *  text proves nothing about what is missing. */
export const MAX_PAGE_BODY_CHARS = 2500;
export const MAX_DESCRIPTION_CHARS = 1000;

const norm = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").trim();
const isFixVersionItem = (field: string, fieldId?: string) =>
  fieldId === 'fixVersions' || norm(field) === 'fix version' || norm(field) === 'fix version/s';
const pageCitation = (pageId: string) => `page:${pageId}`;

export function gatherEvidence(input: ReleaseInput, pages: ConfluencePageInput[]): EvidenceSet {
  const release = input.release;
  const warnings: string[] = [];

  // --- Issues ---------------------------------------------------------------
  const issueItems: IssueEvidence[] = [];
  let shortened = 0;
  for (const issue of [...input.issues].sort((a, b) => compareKeys(a.key, b.key))) {
    const currentFixVersions = issue.fields.fixVersions.map((v) => v.name);
    const inRelease = currentFixVersions.includes(release);
    const releaseChanges = releaseChangesOf(issue, release);
    const wasInRelease = releaseChanges.some((c) => c.change === 'removed');

    if (!inRelease && !wasInRelease) {
      warnings.push(`${issue.key} was provided but has never been in release ${release}; ignored.`);
      continue;
    }
    const fullDescription = (issue.fields.description ?? '').trim();
    const descriptionTruncated = fullDescription.length > MAX_DESCRIPTION_CHARS;
    if (descriptionTruncated) shortened++;
    issueItems.push({
      kind: 'issue',
      id: issue.key,
      summary: issue.fields.summary,
      description: descriptionTruncated ? fullDescription.slice(0, MAX_DESCRIPTION_CHARS) : fullDescription,
      descriptionTruncated,
      issueType: issue.fields.issuetype.name,
      status: issue.fields.status.name,
      resolution: issue.fields.resolution?.name ?? null,
      delivery: inRelease ? deliveryOf(issue) : 'descoped',
      currentFixVersions,
      releaseChanges,
      parentKey: issue.fields.parent?.key,
      linkedPageIds: [], // filled after pages are known
    });
  }
  const issueByKey = new Map(issueItems.map((i) => [i.id, i]));

  if (shortened) warnings.push(`${shortened} issue description(s) are long; only their first ${MAX_DESCRIPTION_CHARS} characters are used.`);

  // --- Pages: only those linked to an issue in the evidence set (scoped evidence) ---
  const pageById = new Map(pages.map((p) => [p.id, p]));
  const linksFromIssues = new Map<string, Set<string>>(); // pageId -> issue keys
  for (const issue of input.issues) {
    if (!issueByKey.has(issue.key)) continue;
    for (const link of issue.remoteLinks ?? []) {
      if (!pageById.has(link.pageId)) {
        warnings.push(`${issue.key} links page ${link.pageId}${link.title ? ` ("${link.title}")` : ''}, which could not be read; not used as evidence.`);
        continue;
      }
      if (!linksFromIssues.has(link.pageId)) linksFromIssues.set(link.pageId, new Set());
      linksFromIssues.get(link.pageId)!.add(issue.key);
    }
  }

  const pageItems: PageEvidence[] = [];
  for (const page of [...pages].sort((a, b) => a.id.localeCompare(b.id))) {
    const keys = new Set(linksFromIssues.get(page.id) ?? []);
    for (const k of page.linkedIssueKeys ?? []) if (issueByKey.has(k)) keys.add(k);
    if (keys.size === 0) {
      warnings.push(`Page ${page.id} ("${page.title}") is not linked to any issue of release ${release}; ignored.`);
      continue;
    }
    const linkedIssueKeys = [...keys].sort(compareKeys);
    const bodyTruncated = page.body.length > MAX_PAGE_BODY_CHARS;
    if (bodyTruncated) warnings.push(`Page ${page.id} ("${page.title}") is long; only its first ${MAX_PAGE_BODY_CHARS} characters are used.`);
    pageItems.push({
      kind: 'page',
      id: pageCitation(page.id),
      title: page.title,
      body: bodyTruncated ? page.body.slice(0, MAX_PAGE_BODY_CHARS) : page.body,
      bodyTruncated,
      linkedIssueKeys,
    });
    for (const k of linkedIssueKeys) issueByKey.get(k)!.linkedPageIds.push(pageCitation(page.id));
  }
  for (const i of issueItems) i.linkedPageIds.sort();

  // --- Versions: the release first, then the others, by name ---
  const versionItems: VersionEvidence[] = [...input.versions]
    .sort((a, b) => (a.name === release ? -1 : b.name === release ? 1 : a.name.localeCompare(b.name)))
    .map((v) => ({
      kind: 'version',
      id: `version:${v.name}`,
      name: v.name,
      isRelease: v.name === release,
      releaseDate: v.releaseDate,
      released: v.released,
      description: v.description,
    }));
  if (!versionItems.some((v) => v.isRelease)) warnings.push(`Release ${release} is not in the project's version list.`);

  const items: EvidenceItem[] = [...versionItems, ...issueItems, ...pageItems];
  const keysWhere = (pred: (i: IssueEvidence) => boolean) => issueItems.filter(pred).map((i) => i.id);
  return {
    project: input.project,
    release,
    items,
    byId: new Map(items.map((i) => [i.id, i])),
    summary: {
      inRelease: issueItems.filter((i) => i.delivery !== 'descoped').length,
      shipped: keysWhere((i) => i.delivery === 'shipped'),
      descoped: keysWhere((i) => i.delivery === 'descoped'),
      pulledIn: keysWhere((i) => i.delivery !== 'descoped' && i.releaseChanges.some((c) => c.change === 'added')),
      notDelivered: keysWhere((i) => i.delivery === 'wont-do' || i.delivery === 'not-done'),
    },
    warnings,
  };
}

function deliveryOf(issue: JiraIssueInput): Delivery {
  const cat = issue.fields.status.statusCategory;
  const category = norm(typeof cat === 'string' ? cat : cat.key);
  if (category !== 'done') return 'not-done';
  const resolution = issue.fields.resolution?.name;
  if (resolution && NOT_DELIVERED_RESOLUTIONS.includes(norm(resolution))) return 'wont-do';
  return 'shipped';
}

/** fixVersion changes into or out of `release`, oldest first. Handles both API styles:
 *  separate items ("3.0" -> null, null -> "3.1") and single items ("3.0" -> "3.1"). */
function releaseChangesOf(issue: JiraIssueInput, release: string): ReleaseChange[] {
  const histories = [...(issue.changelog?.histories ?? [])].sort((a, b) => a.created.localeCompare(b.created));
  const changes: ReleaseChange[] = [];
  for (const h of histories) {
    const items = h.items.filter((it) => isFixVersionItem(it.field, it.fieldId));
    const added = items.map((it) => it.toString).filter((v): v is string => !!v);
    const removed = items.map((it) => it.fromString).filter((v): v is string => !!v);
    if (removed.includes(release) && !added.includes(release)) {
      changes.push({ date: h.created, change: 'removed', otherVersions: added.filter((v) => v !== release) });
    } else if (added.includes(release) && !removed.includes(release)) {
      changes.push({ date: h.created, change: 'added', otherVersions: removed.filter((v) => v !== release) });
    }
  }
  return changes;
}

/** "WL-9" < "WL-10": project, then number. */
function compareKeys(a: string, b: string): number {
  const [pa, na] = a.split('-');
  const [pb, nb] = b.split('-');
  return pa === pb ? Number(na) - Number(nb) : pa.localeCompare(pb);
}
