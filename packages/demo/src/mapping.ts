// Fixture -> live mapping, saved after a load (Forge storage and a generated file), so a live run can be
// scored against expected.json and the live evidence can be diffed against the fixture evidence.

import type { ConfluencePageInput, ReleaseInput } from '@lans/engine';
import { rewriteKeys } from './keys';
import { shiftDatesInText, shiftIsoDate, type DateShift } from './dates';
import type { DemoFixtures } from './fixtures';

export interface DemoMapping {
  formatVersion: 1;
  projectKey: string;
  spaceKey: string;
  /** UTC day the demo was first loaded. */
  loadDay: string;
  fixtureReleaseDate: string;
  releaseDate: string;
  offsetDays: number;
  /** Fixture issue key -> live issue key. */
  keys: Record<string, string>;
  /** Fixture page id (or 'marketing-drafts') -> live Confluence page id. */
  pages: Record<string, string>;
}

export function shiftOf(m: DemoMapping): DateShift {
  return { fixtureReleaseDate: m.fixtureReleaseDate, releaseDate: m.releaseDate, offsetDays: m.offsetDays };
}

/** Evidence ids in expected.json ("WL-120", "page:910012", "version:3.0") -> live ids. */
export function liveEvidenceId(id: string, m: DemoMapping): string {
  if (id.startsWith('page:')) {
    const live = m.pages[id.slice(5)];
    if (!live) throw new Error(`No live page for ${id}`);
    return `page:${live}`;
  }
  if (id.startsWith('version:')) return id;
  const live = m.keys[id];
  if (!live) throw new Error(`No live key for ${id}`);
  return live;
}

/**
 * The fixture's engine inputs as they SHOULD look on the live site: keys, page ids and dates mapped.
 * Everything else (status names, changelog timestamps and authors) stays as in the fixture, so the
 * acceptance diff shows those differences explicitly instead of hiding them.
 */
export function mapFixtureInputs(fx: DemoFixtures, m: DemoMapping): { release: ReleaseInput; pages: ConfluencePageInput[] } {
  const shift = shiftOf(m);
  const key = (k: string) => {
    const live = m.keys[k];
    if (!live) throw new Error(`No live key for ${k}`);
    return live;
  };
  const page = (id: string) => {
    const live = m.pages[id];
    if (!live) throw new Error(`No live page for ${id}`);
    return live;
  };
  const text = (t: string, where: string) => rewriteKeys(shiftDatesInText(t, shift, where).text, m.projectKey, m.keys, where);

  const release: ReleaseInput = {
    ...fx.release,
    versions: fx.release.versions.map((v) => ({ ...v, releaseDate: v.releaseDate ? shiftIsoDate(v.releaseDate, shift) : undefined })),
    issues: fx.release.issues.map((i) => ({
      ...i,
      key: key(i.key),
      fields: {
        ...i.fields,
        summary: text(i.fields.summary, `${i.key} summary`),
        description: i.fields.description ? text(i.fields.description, `${i.key} description`) : i.fields.description,
        ...(i.fields.parent ? { parent: { key: key(i.fields.parent.key) } } : {}),
      },
      ...(i.remoteLinks ? { remoteLinks: i.remoteLinks.map((l) => ({ ...l, pageId: page(l.pageId) })) } : {}),
    })),
  };
  const pages: ConfluencePageInput[] = fx.pages.pages.map((p) => ({
    ...p,
    id: page(p.id),
    title: text(p.title, `page ${p.id} title`),
    body: text(p.body, `page ${p.id}`),
    ...(p.linkedIssueKeys ? { linkedIssueKeys: p.linkedIssueKeys.map(key) } : {}),
  }));
  return { release, pages };
}
