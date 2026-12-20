import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gatherEvidence, MAX_DESCRIPTION_CHARS, MAX_PAGE_BODY_CHARS, type IssueEvidence } from './gatherEvidence';
import { formatEvidence, formatEvidenceItem, quotableText, SHORTENED_MARKER } from './formatEvidence';
import type { ConfluencePageInput, JiraIssueInput, ReleaseInput } from './inputs';

const FIXTURES = join(__dirname, '../../../fixtures/demo');
const load = (f: string) => JSON.parse(readFileSync(join(FIXTURES, f), 'utf8'));
const release: ReleaseInput = load('jira-release.json');
const pages: ConfluencePageInput[] = load('confluence-pages.json').pages;
const expected = load('expected.json');

const issue = (set: ReturnType<typeof gatherEvidence>, key: string) => set.byId.get(key) as IssueEvidence;

// ---------- on the demo fixtures ----------

test('demo: 39 issues in 3.0, 3 descoped, with where they went and who moved them', () => {
  const set = gatherEvidence(release, pages);
  assert.equal(set.summary.inRelease, 39);
  assert.deepEqual(set.summary.descoped, ['WL-115', 'WL-120', 'WL-125']);
  const wl120 = issue(set, 'WL-120');
  assert.equal(wl120.delivery, 'descoped');
  assert.deepEqual(wl120.releaseChanges, [{ date: '2026-10-14T15:40:00.000+0000', change: 'removed', otherVersions: ['3.1'] }]);
  assert.deepEqual(issue(set, 'WL-125').releaseChanges[0].otherVersions, []); // back to backlog
});

test('demo: delivery state is decided in code (Won\'t Do, In Progress, pulled in)', () => {
  const set = gatherEvidence(release, pages);
  assert.equal(issue(set, 'WL-106').delivery, 'shipped');
  assert.equal(issue(set, 'WL-136').delivery, 'wont-do');
  assert.equal(issue(set, 'WL-138').delivery, 'not-done');
  assert.deepEqual(set.summary.notDelivered, ['WL-136', 'WL-138']);
  assert.deepEqual(set.summary.pulledIn, ['WL-137']);
  assert.equal(issue(set, 'WL-137').releaseChanges[0].change, 'added');
  assert.deepEqual(issue(set, 'WL-137').releaseChanges[0].otherVersions, ['3.1']);
});

test('demo: pages are linked both ways and every id the ground truth cites exists', () => {
  const set = gatherEvidence(release, pages);
  assert.deepEqual(issue(set, 'WL-120').linkedPageIds, ['page:910012']);
  assert.deepEqual(issue(set, 'WL-123').linkedPageIds, ['page:910015']); // only page->issue link in the fixture
  const cited: string[] = expected.claims.flatMap((c: { evidence: string[] }) => c.evidence);
  assert.deepEqual(cited.filter((id) => !set.byId.has(id)), []);
  assert.deepEqual(set.warnings, []);
});

test('demo: deterministic order and formatting (prompt hashing relies on it)', () => {
  const a = gatherEvidence(release, pages);
  const b = gatherEvidence({ ...release, issues: [...release.issues].reverse() }, [...pages].reverse());
  assert.deepEqual(a.items.map((i) => i.id), b.items.map((i) => i.id));
  assert.equal(formatEvidence(a.items, '3.0'), formatEvidence(b.items, '3.0'));
  assert.deepEqual(a.items.slice(0, 2).map((i) => i.id), ['version:3.0', 'version:3.1']);
});

test('demo: formatted evidence states the descoping in plain words', () => {
  const set = gatherEvidence(release, pages);
  const text = formatEvidenceItem(set.byId.get('WL-120')!, '3.0');
  assert.match(text, /^\[WL-120\] Story: Two-way calendar sync/);
  assert.match(text, /Delivery: DESCOPED/);
  assert.match(text, /Change 2026-10-14: removed from 3\.0, moved to 3\.1\./);
  assert.match(formatEvidenceItem(set.byId.get('WL-136')!, '3.0'), /NOT DELIVERED/);
});

// ---------- edge cases and real-API shapes ----------

const baseIssue = (key: string, over: Partial<JiraIssueInput['fields']> = {}, extra: Partial<JiraIssueInput> = {}): JiraIssueInput => ({
  key,
  fields: {
    summary: `Issue ${key}`,
    issuetype: { name: 'Story' },
    status: { name: 'Done', statusCategory: { key: 'done' } }, // REST API object shape
    resolution: { name: 'Done' },
    fixVersions: [{ name: '1.0' }],
    ...over,
  },
  ...extra,
});
const mini = (issues: JiraIssueInput[]): ReleaseInput => ({
  project: { key: 'X', name: 'X' },
  versions: [{ id: '1', name: '1.0', released: false }, { id: '2', name: '1.1', released: false }],
  release: '1.0',
  issues,
});

test('single-item changelog style ("1.0" -> "1.1") is detected as descoped', () => {
  const set = gatherEvidence(
    mini([
      baseIssue('X-1', { fixVersions: [{ name: '1.1' }], status: { name: 'To Do', statusCategory: { key: 'new' } }, resolution: null }, {
        changelog: { histories: [{ created: '2026-01-02T00:00:00.000+0000', items: [{ field: 'Fix Version', fromString: '1.0', toString: '1.1' }] }] },
      }),
    ]),
    [],
  );
  assert.deepEqual(set.summary.descoped, ['X-1']);
  assert.deepEqual(issue(set, 'X-1').releaseChanges[0].otherVersions, ['1.1']);
});

test('removed then re-added counts as in the release, with both changes kept', () => {
  const set = gatherEvidence(
    mini([
      baseIssue('X-2', {}, {
        changelog: {
          histories: [
            { created: '2026-01-05T00:00:00.000+0000', items: [{ field: 'Fix Version', fromString: null, toString: '1.0' }] },
            { created: '2026-01-01T00:00:00.000+0000', items: [{ field: 'Fix Version', fromString: '1.0', toString: null }] },
          ],
        },
      }),
    ]),
    [],
  );
  assert.equal(issue(set, 'X-2').delivery, 'shipped');
  assert.deepEqual(issue(set, 'X-2').releaseChanges.map((c) => c.change), ['removed', 'added']); // sorted by date
});

test('curly-apostrophe "Won’t Fix" and "Duplicate" are not delivered', () => {
  const set = gatherEvidence(
    mini([baseIssue('X-3', { resolution: { name: 'Won’t Fix' } }), baseIssue('X-4', { resolution: { name: 'Duplicate' } })]),
    [],
  );
  assert.deepEqual(set.summary.notDelivered, ['X-3', 'X-4']);
});

test('unreadable linked page, unlinked page and unrelated issue each produce a warning', () => {
  const set = gatherEvidence(
    mini([
      baseIssue('X-5', {}, { remoteLinks: [{ pageId: '999', title: 'Secret plan' }] }),
      baseIssue('X-6', { fixVersions: [{ name: '1.1' }] }), // never in 1.0
    ]),
    [{ id: '500', title: 'Unrelated page', body: 'text' }],
  );
  assert.equal(set.byId.has('X-6'), false);
  assert.equal(set.byId.has('page:500'), false);
  assert.equal(set.warnings.length, 3);
  assert.match(set.warnings.join('\n'), /X-5 links page 999 \("Secret plan"\), which could not be read/);
  assert.match(set.warnings.join('\n'), /Page 500 .* not linked to any issue/);
  assert.match(set.warnings.join('\n'), /X-6 .* never been in release 1\.0/);
});

test('long page bodies are truncated, flagged and warned about', () => {
  const set = gatherEvidence(mini([baseIssue('X-7')]), [{ id: '600', title: 'Long', body: 'a'.repeat(MAX_PAGE_BODY_CHARS + 10), linkedIssueKeys: ['X-7'] }]);
  const page = set.byId.get('page:600');
  assert.ok(page?.kind === 'page' && page.bodyTruncated && page.body.length === MAX_PAGE_BODY_CHARS);
  assert.match(set.warnings[0], /only its first/);
  const text = formatEvidenceItem(page!, set.release);
  assert.ok(text.endsWith(SHORTENED_MARKER), 'the prompt marks the cut');
  assert.ok(!quotableText(page!, set.release).includes(SHORTENED_MARKER), 'the marker is never quotable');
});

test('long issue descriptions are cut to MAX_DESCRIPTION_CHARS and marked; short ones are untouched', () => {
  const long = { ...baseIssue('X-8'), fields: { ...baseIssue('X-8').fields, description: 'b'.repeat(MAX_DESCRIPTION_CHARS + 50) } };
  const set = gatherEvidence(mini([long, baseIssue('X-9')]), []);
  const cut = set.byId.get('X-8') as IssueEvidence;
  const kept = set.byId.get('X-9') as IssueEvidence;
  assert.ok(cut.descriptionTruncated && cut.description.length === MAX_DESCRIPTION_CHARS);
  assert.ok(!kept.descriptionTruncated && !formatEvidenceItem(kept, set.release).includes(SHORTENED_MARKER));
  assert.ok(formatEvidenceItem(cut, set.release).includes(SHORTENED_MARKER));
  assert.ok(!quotableText(cut, set.release).includes(SHORTENED_MARKER));
  assert.ok(set.warnings.some((w) => /1 issue description\(s\) are long/.test(w)));
});

test('the demo has no text long enough to be shortened', () => {
  const set = gatherEvidence(release, load('confluence-pages.json').pages);
  assert.ok(set.items.every((i) => !(i.kind === 'issue' && i.descriptionTruncated) && !(i.kind === 'page' && i.bodyTruncated)));
});
