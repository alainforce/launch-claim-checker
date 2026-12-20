// Reasons come from the model and sometimes cite a page by its internal evidence id ("(page:4849665)"),
// which means nothing to a marketer. For display only, split a reason into plain text and page ids that
// a surface (the panel; later the Rovo agent and MCP tool) shows as the page's title, using the evidence
// labels the backend returns. The stored reason is never changed.
//
// Pure and import-free on purpose: the panel's frontend bundle imports this file through the subpath
// "@lans/check/reason", so it must not pull in backend code.

export type ReasonPart = { text: string } | { evidenceId: string };

const PAGE_ID = /\bpage:\d+\b/g;

/** The word right before " (" at the end of `text`, e.g. "DEC-015" in "WL-5 and DEC-015 (". */
const NAME_BEFORE_PAREN = /([A-Za-z0-9][A-Za-z0-9._-]*) \($/;
/** "(NAME)" right after a page id, e.g. " (DEC-015)" in "page:4816917 (DEC-015) says". */
const NAME_IN_PAREN_AFTER = /^ \(([A-Za-z0-9][A-Za-z0-9._-]*)\)/;

/** True if `title` starts with `name` as a whole word ("DEC-015: Staff limit" starts with "DEC-015"). */
function titleStartsWith(title: string, name: string): boolean {
  if (!title.toLowerCase().startsWith(name.toLowerCase())) return false;
  const next = title.charAt(name.length);
  return next === '' || !/[A-Za-z0-9]/.test(next);
}

/**
 * Split `reason` at every `page:<digits>` that has a label in `known`. Unknown page ids stay in the
 * text as written (we never guess a title), and issue keys or version ids are left alone.
 *
 * The model often writes a page's short name next to its id: "DEC-015 (page:4816917)" or
 * "page:4816917 (DEC-015)". Since the page title already starts with that name ("DEC-015: Staff limit
 * per location for 3.0"), showing both would read "DEC-015 (DEC-015: ...)". In that case the name and
 * the brackets are dropped and only the title is shown.
 */
export function reasonParts(reason: string, known: Record<string, { label: string }>): ReasonPart[] {
  const parts: ReasonPart[] = [];
  let cursor = 0;
  for (const m of reason.matchAll(PAGE_ID)) {
    if (!Object.prototype.hasOwnProperty.call(known, m[0])) continue;
    const title = known[m[0]].label;
    let start = m.index!;
    let end = start + m[0].length;
    const before = reason.slice(cursor, start);
    const nameBefore = NAME_BEFORE_PAREN.exec(before);
    if (nameBefore && reason.charAt(end) === ')' && titleStartsWith(title, nameBefore[1])) {
      start -= nameBefore[0].length;
      end += 1;
    } else {
      const nameAfter = NAME_IN_PAREN_AFTER.exec(reason.slice(end));
      if (nameAfter && titleStartsWith(title, nameAfter[1])) end += nameAfter[0].length;
    }
    if (start > cursor) parts.push({ text: reason.slice(cursor, start) });
    parts.push({ evidenceId: m[0] });
    cursor = end;
  }
  if (cursor < reason.length) parts.push({ text: reason.slice(cursor) });
  return parts;
}

/** The reason as plain text, each known page id replaced by its title (for chat surfaces: Rovo, MCP). */
export function reasonText(reason: string, known: Record<string, { label: string }>): string {
  return reasonParts(reason, known)
    .map((p) => ('evidenceId' in p ? known[p.evidenceId].label : p.text))
    .join('');
}
