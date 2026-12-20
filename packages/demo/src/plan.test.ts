import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gatherEvidence, formatEvidence } from '@lans/engine';
import { buildSeedPlan, renderPageStorage, PlanError, MARKETING_DRAFTS_ID, DEMO_MARKER } from './plan';
import { SEED_STEPS } from './steps';
import { mapFixtureInputs, liveEvidenceId, type DemoMapping } from './mapping';
import { KeyMappingError } from './keys';
import { fixtures, type DemoFixtures } from './fixtures';

const RELEASE = '2027-01-19'; // fixture 2026-12-08 + 42 days
const plan = buildSeedPlan(fixtures, RELEASE);
const byKey = new Map(plan.issues.map((i) => [i.fixtureKey, i]));

test('42 issues, every parent created before its children', () => {
  assert.equal(plan.issues.length, 42);
  assert.deepEqual(plan.issues.slice(0, 4).map((i) => i.fixtureKey), ['WL-101', 'WL-102', 'WL-103', 'WL-104']);
  const seen = new Set<string>();
  for (const i of plan.issues) {
    if (i.parentFixtureKey) assert.ok(seen.has(i.parentFixtureKey), `${i.fixtureKey} before its parent`);
    seen.add(i.fixtureKey);
  }
});

test('fixVersion history: created in the old release, then moved (one changelog entry each)', () => {
  const moved = plan.issues.filter((i) => i.fixVersionMoves.length > 0).map((i) => [i.fixtureKey, i.createFixVersions, i.fixVersionMoves]);
  assert.deepEqual(moved, [
    ['WL-115', ['3.0'], [['3.1']]], // descoped to 3.1
    ['WL-120', ['3.0'], [['3.1']]], // descoped to 3.1 (DEC-012)
    ['WL-125', ['3.0'], [[]]], // removed to the backlog
    ['WL-137', ['3.1'], [['3.0']]], // pulled into 3.0
  ]);
  for (const i of plan.issues.filter((x) => x.fixVersionMoves.length === 0)) assert.deepEqual(i.createFixVersions, i.finalFixVersions, i.fixtureKey);
});

test('statuses: Won\'t Do becomes Done + resolution Won\'t Do; the rest map directly', () => {
  assert.deepEqual(byKey.get('WL-136')!.target, { status: 'Done', resolution: "Won't Do" });
  assert.deepEqual(byKey.get('WL-138')!.target, { status: 'In Progress', resolution: null });
  for (const k of ['WL-115', 'WL-120', 'WL-125']) assert.deepEqual(byKey.get(k)!.target, { status: 'To Do', resolution: null }, k);
  assert.equal(plan.issues.filter((i) => i.target.status === 'Done' && i.target.resolution === 'Done').length, 37);
});

test('an unreproducible status fails loudly', () => {
  const fx: DemoFixtures = structuredClone(fixtures);
  fx.release.issues[0].fields.status = { name: 'In Review', statusCategory: 'indeterminate' };
  assert.throws(() => buildSeedPlan(fx, RELEASE), PlanError);
});

test('issue text may not mention other issue keys (they are created before keys are known)', () => {
  const fx: DemoFixtures = structuredClone(fixtures);
  fx.release.issues[0].fields.description = 'See WL-120.';
  assert.throws(() => buildSeedPlan(fx, RELEASE), /mentions WL-120/);
});

test('6 issue -> page links, all to fixture pages', () => {
  const links = plan.issues.flatMap((i) => i.linkedPageFixtureIds.map((p) => `${i.fixtureKey}>${p}`));
  assert.deepEqual(links, ['WL-104>910012', 'WL-106>910014', 'WL-119>910012', 'WL-120>910012', 'WL-122>910015', 'WL-123>910015']);
});

test('versions keep their names, dates shift by the offset', () => {
  assert.equal(plan.shift.offsetDays, 42);
  assert.deepEqual(plan.versions.map((v) => [v.name, v.releaseDate, v.released]), [
    ['3.0', '2027-01-19', false],
    ['3.1', '2027-03-30', false],
  ]);
});

test('project and space carry the ownership marker', () => {
  assert.equal(plan.project.key, 'WL');
  assert.ok(plan.project.description.includes(DEMO_MARKER));
  assert.equal(plan.space.key, 'SHIFT');
  assert.ok(plan.space.description.includes(DEMO_MARKER));
});

test('pages: 3 decisions, then Marketing drafts, then the draft under it as a rough draft', () => {
  assert.deepEqual(plan.pages.map((p) => [p.fixtureId, p.parent]), [
    ['910012', 'home'], ['910014', 'home'], ['910015', 'home'], [MARKETING_DRAFTS_ID, 'home'], ['920001', MARKETING_DRAFTS_ID],
  ]);
  const draft = plan.pages[4];
  assert.equal(draft.title, 'Introducing Wardloom 3.0 (Draft)');
  assert.equal(draft.contentState, 'Rough draft');
  assert.ok(draft.text.includes('Wardloom 3.0 is available on January 19.'));
  assert.ok(plan.pages[0].text.startsWith('Status: Decided (2026-11-25).'));
});

test('page bodies get live keys; a missing key fails', () => {
  const keyMap = { 'WL-120': 'WL-19', 'WL-119': 'WL-18' };
  const storage = renderPageStorage(plan, plan.pages[0], keyMap);
  assert.ok(storage.includes('Two-way calendar sync (WL-19)'));
  assert.ok(storage.includes('per staff member, WL-18)'));
  assert.ok(!/WL-1\d\d/.test(storage));
  assert.throws(() => renderPageStorage(plan, plan.pages[2], keyMap), KeyMappingError);
});

test('steps: unique ids, each step after everything it needs', () => {
  const ids = SEED_STEPS.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  SEED_STEPS.forEach((s, index) => {
    for (const n of s.needs) assert.ok(ids.indexOf(n) > -1 && ids.indexOf(n) < index, `${s.id} needs ${n}`);
  });
});

// --- Mapping -----------------------------------------------------------------------------------------

function sampleMapping(): DemoMapping {
  const keys: Record<string, string> = {};
  plan.issues.forEach((i, n) => (keys[i.fixtureKey] = `WL-${n + 1}`));
  return {
    formatVersion: 1, projectKey: 'WL', spaceKey: 'SHIFT', loadDay: '2027-01-05',
    fixtureReleaseDate: '2026-12-08', releaseDate: RELEASE, offsetDays: 42,
    keys, pages: { '910012': '5001', '910014': '5002', '910015': '5003', [MARKETING_DRAFTS_ID]: '5004', '920001': '5005' },
  };
}

test('identity mapping reproduces the fixture inputs exactly', () => {
  const keys = Object.fromEntries(plan.issues.map((i) => [i.fixtureKey, i.fixtureKey]));
  const pages = { '910012': '910012', '910014': '910014', '910015': '910015' };
  const m: DemoMapping = { ...sampleMapping(), keys, pages, releaseDate: '2026-12-08', offsetDays: 0 };
  const mapped = mapFixtureInputs(fixtures, m);
  assert.deepEqual(mapped.release, fixtures.release);
  assert.deepEqual(mapped.pages, fixtures.pages.pages);
});

test('mapped fixture evidence = fixture evidence with keys, page ids and dates mapped', () => {
  const m = sampleMapping();
  const mapped = mapFixtureInputs(fixtures, m);
  const live = formatEvidence(gatherEvidence(mapped.release, mapped.pages).items, '3.0');
  assert.ok(live.includes('[WL-19] Story: Two-way calendar sync'), 'WL-120 is the 19th issue');
  assert.ok(live.includes('[page:5001] Confluence page "DEC-012: Move two-way calendar sync to Wardloom 3.1"'));
  assert.ok(live.includes('release date 2027-01-19'));
  assert.ok(live.includes('Status: Decided (2026-11-25).'));
  assert.ok(!/WL-1\d\d|page:9100/.test(live), 'no fixture ids left');
  assert.equal(liveEvidenceId('WL-136', m), m.keys['WL-136']);
  assert.equal(liveEvidenceId('page:910015', m), 'page:5003');
  assert.equal(liveEvidenceId('version:3.0', m), 'version:3.0');
});
