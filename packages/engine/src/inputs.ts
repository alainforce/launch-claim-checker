// Input shapes for gatherEvidence. A subset of the Jira Cloud REST v3 / Confluence shapes, so the
// live adapter (outside the engine) can pass API data through with minimal mapping.
// Text fields are PLAIN TEXT: converting Jira ADF / Confluence storage format is the adapter's job.

export interface JiraChangeItem {
  field: string; // "Fix Version" for fixVersion changes
  fieldId?: string; // "fixVersions"
  fromString: string | null;
  toString: string | null;
}

/** No author field: who made a change is personal data the engine never needs. Extra fields in raw
 *  API data are ignored (gatherEvidence reads only `created` and `items`). */
export interface JiraHistory {
  created: string; // ISO timestamp
  items: JiraChangeItem[];
}

export interface JiraIssueInput {
  key: string;
  fields: {
    summary: string;
    description?: string | null;
    issuetype: { name: string };
    // The REST API returns statusCategory as an object ({ key: "done" }); fixtures may use a string.
    status: { name: string; statusCategory: string | { key: string } };
    resolution: { name: string } | null;
    fixVersions: { name: string }[];
    parent?: { key: string };
  };
  changelog?: { histories: JiraHistory[] };
  /** Confluence pages linked from the issue (remote links resolved to page ids by the adapter). */
  remoteLinks?: { pageId: string; title?: string }[];
}

export interface JiraVersionInput {
  id: string;
  name: string;
  description?: string;
  releaseDate?: string;
  released: boolean;
}

export interface ReleaseInput {
  project: { key: string; name: string };
  versions: JiraVersionInput[];
  /** Name of the release (fixVersion) the document is about. */
  release: string;
  /** Issues where fixVersion = release OR fixVersion WAS release (JQL), with changelog. */
  issues: JiraIssueInput[];
}

export interface ConfluencePageInput {
  id: string;
  title: string;
  spaceKey?: string;
  body: string;
  /** Issues the page links to (e.g. Jira macros on the page). */
  linkedIssueKeys?: string[];
}
