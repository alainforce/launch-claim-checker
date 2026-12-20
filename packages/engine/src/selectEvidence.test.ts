import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gatherEvidence } from './gatherEvidence';
import { rank, selectForFirstPass, selectForVerification, terms } from './selectEvidence';
import type { Claim } from './types';

const FIXTURES = join(__dirname, '../../../fixtures/demo');
const load = (f: string) => JSON.parse(readFileSync(join(FIXTURES, f), 'utf8'));
const SET = gatherEvidence(load('jira-release.json'), load('confluence-pages.json').pages);
const claim = (text: string): Claim => ({ id: 'c1', text, quote: text, start: 0, type: 'fact' });
const SELECT = { allEvidenceMaxTokens: 0, firstPassTopK: 5, verifyTopK: 20, firstPassDescopedTopK: 5, verifyDescopedTopK: 15 };
const EXPECTED = load('expected.json') as { claims: { id: string; text: string; quote: string }[] };
const demoClaim = (id: string): Claim => {
  const e = EXPECTED.claims.find((c) => c.id === id)!;
  return { id, text: e.text, quote: e.quote, start: 0, type: 'fact' };
};

test('size switch: the demo evidence fits, so both passes see everything', () => {
  const c = claim('Each location can now schedule up to 500 staff.');
  const first = selectForFirstPass(c, SET);
  assert.equal(first.mode, 'all');
  assert.equal(selectForVerification(c, SET, first.ids).ids.length, SET.items.length);
});

test('ranking puts the obviously relevant items first', () => {
  assert.equal(rank(claim('Every change to a schedule is recorded in an audit log and kept for 90 days.'), SET)[0].id, 'WL-130');
  // The decision page (about "500 staff per location") and the issue both belong at the top.
  const top2 = rank(claim('Each location can now schedule up to 500 staff.'), SET).slice(0, 2).map((i) => i.id);
  assert.deepEqual([...top2].sort(), ['WL-122', 'page:910015']);
});

test('selected mode: the release version is always included; linked pages follow their issues', () => {
  const sel = selectForFirstPass(claim('Each location can now schedule up to 500 staff.'), SET, SELECT);
  assert.equal(sel.mode, 'selected');
  for (const must of ['version:3.0', 'WL-122', 'page:910015']) assert.ok(sel.ids.includes(must), must);
  const order = SET.items.map((i) => i.id);
  assert.deepEqual(sel.ids, [...sel.ids].sort((a, b) => order.indexOf(a) - order.indexOf(b)), 'canonical order');
});

test('second-check selection is wider and contains the first pass, even items it would not rank', () => {
  const c = claim('Your calendar stays in sync both ways.');
  const first = selectForFirstPass(c, SET, SELECT);
  const firstPlusOdd = [...first.ids, 'WL-131']; // pretend the first pass also saw an unrelated item
  const second = selectForVerification(c, SET, firstPlusOdd, SELECT);
  assert.ok(firstPlusOdd.every((id) => second.ids.includes(id)));
  assert.ok(second.ids.length > first.ids.length);
  assert.ok(second.ids.includes('WL-119'), 'the shipped read-only feed is in the wider view');
});

test('terms: lowercases, drops stopwords, keeps version numbers, light plural stemming', () => {
  // "shifts" (6 letters) is stemmed; "plus" (4 letters) is below the stemming threshold.
  assert.deepEqual([...terms('The Shifts are now in 3.0 and 2.x, plus SAML!')], ['shift', '3.0', '2.x', 'plus', 'saml']);
});

// PROMPT_VERSION 5: only the most relevant descoped issues are selected (Kafka 4.4.0 had 66, all in every prompt).
test('selected mode, demo: the descoped feature and the Won\'t Do half-sentence still get their issue', () => {
  // C07/C25: two-way calendar sync, descoped (WL-120); C21: holiday pay rates, Won't Do (WL-136).
  for (const [id, issue] of [['C07', 'WL-120'], ['C25', 'WL-120'], ['C21', 'WL-136'], ['C03', 'WL-106']] as const) {
    const c = demoClaim(id);
    const first = selectForFirstPass(c, SET, SELECT);
    assert.equal(first.mode, 'selected');
    assert.ok(first.ids.includes(issue), `${id}: first pass includes ${issue}`);
    assert.ok(selectForVerification(c, SET, first.ids, SELECT).ids.includes(issue), `${id}: second check includes ${issue}`);
  }
});

test('selected mode: descoped issues unrelated to the claim are left out, related ones are capped', () => {
  const sel = selectForFirstPass(claim('Each location can now schedule up to 500 staff.'), SET, SELECT);
  assert.ok(!sel.ids.includes('WL-120'), 'calendar sync (descoped) has nothing to do with staff limits');
  const one = selectForFirstPass(demoClaim('C07'), SET, { ...SELECT, firstPassTopK: 0, firstPassDescopedTopK: 1 });
  assert.deepEqual(one.ids.filter((id) => ['WL-115', 'WL-120', 'WL-125'].includes(id)), ['WL-120'], 'top 1 descoped = the most relevant');
});

test('selection is deterministic: same input, same ids', () => {
  for (const id of ['C03', 'C07', 'C21']) {
    const a = selectForFirstPass(demoClaim(id), SET, SELECT).ids;
    const b = selectForFirstPass(demoClaim(id), gatherEvidence(load('jira-release.json'), load('confluence-pages.json').pages), SELECT).ids;
    assert.deepEqual(a, b);
  }
});
