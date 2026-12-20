// Jira remote link -> Confluence page id.
// Links come in three shapes (all must work):
// - globalId "appId=<applink id>&pageId=<id>"  (links Jira creates itself, e.g. "mentioned in" or the UI)
// - object.url ".../pages/viewpage.action?pageId=<id>"  (our demo loader, older links)
// - object.url ".../wiki/spaces/<KEY>/pages/<id>/<Title>"  (links pasted from the browser)

export interface RemoteLinkJson {
  globalId?: string;
  application?: { type?: string; name?: string };
  relationship?: string;
  object?: { url?: string; title?: string };
}

/** The Confluence page id a remote link points to, or null if it isn't a Confluence page link.
 *  When `confluenceBase` (e.g. "https://site.atlassian.net/wiki") is given, URLs on other hosts are ignored. */
export function pageIdFromRemoteLink(link: RemoteLinkJson, confluenceBase?: string): string | null {
  const fromGlobal = link.globalId ? /(?:^|[&?:])pageId=(\d+)(?:&|$)/.exec(link.globalId) : null;
  const url = link.object?.url;
  const isConfluenceApp = link.application?.type === 'com.atlassian.confluence';

  if (fromGlobal && (isConfluenceApp || /\bappId=/.test(link.globalId!))) {
    if (!url || sameSite(url, confluenceBase)) return fromGlobal[1];
  }
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!sameSite(url, confluenceBase)) return null;
  const query = parsed.searchParams.get('pageId');
  if (query && /^\d+$/.test(query)) return query;
  const path = /\/wiki\/(?:spaces\/[^/]+\/)?pages\/(\d+)(?:[/?#]|$)/.exec(parsed.pathname);
  if (path) return path[1];
  return null;
}

function sameSite(url: string, base?: string): boolean {
  if (!base) return true;
  try {
    return new URL(url).host === new URL(base).host;
  } catch {
    return false;
  }
}
