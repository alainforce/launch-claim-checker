// Render evidence items as compact, stable text for the judge prompt.
// Deterministic (same items -> same text), because recordings are keyed on the full prompt.
// Every item starts with its citation id in brackets: the judge must cite those ids.

import type { EvidenceItem, IssueEvidence } from './gatherEvidence';

const DELIVERY_LABEL: Record<IssueEvidence['delivery'], string> = {
  shipped: 'SHIPPED in this release',
  'wont-do': 'NOT DELIVERED (closed without being done)',
  'not-done': 'NOT FINISHED (still open)',
  descoped: 'DESCOPED (removed from this release)',
};

const day = (iso: string) => iso.slice(0, 10);

/** Appended where text was cut to its cap (MAX_DESCRIPTION_CHARS / MAX_PAGE_BODY_CHARS). The judge prompts say
 *  what it means. Outside the quotable text, so it can never serve as an excerpt. */
export const SHORTENED_MARKER = '[...shortened]';

interface ItemLines {
  lines: string[];
  /** Lines that carry content an excerpt may be taken from. Excludes our own status/delivery
   *  label and the list of linked pages, so a generic label like "SHIPPED in this release"
   *  can never serve as a supporting or conflicting excerpt. */
  quotable: string[];
}

function itemLines(item: EvidenceItem, release: string): ItemLines {
  switch (item.kind) {
    case 'version': {
      const role = item.isRelease ? 'the release this document is about' : 'another version';
      const date = item.releaseDate ? `release date ${item.releaseDate}` : 'no release date';
      const lines = [`[${item.id}] Version ${item.name} (${role}); ${date}; ${item.released ? 'released' : 'not released yet'}.`];
      if (item.description) lines.push(`  Description: ${item.description}`);
      return { lines, quotable: lines };
    }
    case 'issue': {
      const resolution = item.resolution ? `, resolution ${item.resolution}` : '';
      const header = `[${item.id}] ${item.issueType}: ${item.summary}`;
      const status = `  Status: ${item.status}${resolution}. Delivery: ${DELIVERY_LABEL[item.delivery]}. Current fix versions: ${item.currentFixVersions.join(', ') || 'none'}.`;
      const changes = item.releaseChanges.map((c) =>
        c.change === 'removed'
          ? `  Change ${day(c.date)}: removed from ${release}${c.otherVersions.length ? `, moved to ${c.otherVersions.join(', ')}` : ', not moved to another version'}.`
          : `  Change ${day(c.date)}: added to ${release}${c.otherVersions.length ? ` (from ${c.otherVersions.join(', ')})` : ''}.`,
      );
      const description = item.description ? [`  Description: ${item.description}`] : [];
      const cut = item.descriptionTruncated ? [`  ${SHORTENED_MARKER}`] : [];
      const links = item.linkedPageIds.length ? [`  Linked pages: ${item.linkedPageIds.join(', ')}`] : [];
      return { lines: [header, status, ...changes, ...description, ...cut, ...links], quotable: [header, ...changes, ...description] };
    }
    case 'page': {
      const header = `[${item.id}] Confluence page "${item.title}" (linked from ${item.linkedIssueKeys.join(', ')})`;
      const body = `  ${item.body.replace(/\n+/g, '\n  ')}`;
      const cut = item.bodyTruncated ? [`  ${SHORTENED_MARKER}`] : [];
      return { lines: [header, body, ...cut], quotable: [header, body] };
    }
  }
}

export function formatEvidenceItem(item: EvidenceItem, release: string): string {
  return itemLines(item, release).lines.join('\n');
}

/** The part of an item's formatted text that excerpts may be quoted from. */
export function quotableText(item: EvidenceItem, release: string): string {
  return itemLines(item, release).quotable.join('\n');
}

export function formatEvidence(items: EvidenceItem[], release: string): string {
  return items.map((i) => formatEvidenceItem(i, release)).join('\n\n');
}
