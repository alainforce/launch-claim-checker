import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Claim, ClaimResult, PassRecord } from '@lans/engine';
import { accountIdFromContext } from './account';
import type { CheckRun, SlotState } from './model';
import { toolResult, TOOL_QUOTE_MAX_CHARS } from './tool';
import { buildCheckView } from './view';

const USER = accountIdFromContext({ accountId: '712020:2f7f9a71-029b-436d-a702-002f2757252d' });
const run = (over: Partial<CheckRun> = {}): CheckRun => ({
  formatVersion: 1, runId: 'rabc123456', promptVersion: 5, models: { extract: 'claude-sonnet-5', judge: 'claude-sonnet-5' }, accountId: USER, pageId: '4915201', pageVersion: 3, pageTitle: 'Draft',
  projectKey: 'WL', release: '3.0', createdAt: '2026-11-20T10:00:00Z', status: 'judging', snapshotChunks: 1, notes: [], ...over,
});
const draft = JSON.parse(readFileSync(join(__dirname, '../../../fixtures/demo/launch-draft.json'), 'utf8')).body as string;
const claim = (id: string, quote: string, type: Claim['type'] = 'fact'): Claim => ({ id, text: quote, quote, start: draft.indexOf(quote), type });
const pass = (excerpt: string, id: string, reason = 'first-pass reason'): PassRecord => ({ evidenceMode: 'all', evidenceIds: [id], citations: [id], invalidCitations: [], verdict: 'Contradicted', reason, excerpt, excerptMatch: { text: excerpt, evidenceId: id } });
const result = (c: Claim, verdict: ClaimResult['verdict'], extra: Partial<ClaimResult> = {}): ClaimResult => ({
  claimId: c.id, text: c.text, quote: c.quote, start: c.start, claimType: c.type, verdict, reason: `${verdict} because`, citations: [], notes: [], ...extra,
});

const evidence = {
  'WL-5': { label: 'WL-5 Staff limit 250', href: '/browse/WL-5' },
  'WL-19': { label: "WL-19 Holiday pay rates (Won't Do)", href: '/browse/WL-19' },
  'WL-17': { label: 'WL-17 Labor cost estimate', href: '/browse/WL-17' },
  'page:4816917': { label: 'DEC-015: Staff limit per location for 3.0', href: '/wiki/pages/viewpage.action?pageId=4816917' },
  'version:3.0': { label: 'Release 3.0 (2026-12-02)' },
};
const SITE = 'https://example.atlassian.net';

const c1 = claim('c1', 'The labor cost estimate now appears right in the schedule view');
const c2 = claim('c2', 'includes holiday pay rates');
const c3 = claim('c3', 'Each location can now schedule up to 500 staff');
const c4 = claim('c4', 'Export schedules to CSV in one click');
const c5 = claim('c5', 'Wardloom is the scheduling tool clinic managers love most', 'opinion');
const c6 = claim('c6', 'Large schedules load twice as fast as in Wardloom 2.x');

// A stray "analysis" on a stored result must not pass through (the engine never stores it; this proves the
// output picks its fields one by one).
const withAnalysis = (r: ClaimResult) => ({ ...r, analysis: 'SECRET-ANALYSIS', firstPass: r.firstPass && { ...r.firstPass, analysis: 'SECRET-ANALYSIS' } }) as ClaimResult;

function midRun() {
  const slots = new Map<string, SlotState>([
    ['c1', { state: 'final', result: result(c1, 'Supported', { citations: ['WL-17'], excerpt: { text: 'Shows the estimated labor cost', evidenceId: 'WL-17' } }) }],
    ['c2', { state: 'final', result: withAnalysis(result(c2, 'Contradicted', { reason: 'WL-19 was closed as Won\'t Do (page:4816917).', citations: ['WL-19'], firstPass: pass('Holiday pay multipliers are not applied', 'WL-19'), secondCheck: pass("closed as Won't Do", 'WL-19'), excerpt: { text: "closed as Won't Do", evidenceId: 'WL-19' } })) }],
    // Waiting for its second check: the first pass says Contradicted, which must NOT show.
    ['c3', { state: 'verifying', pending: { claim: c3, first: pass('UNCONFIRMED-EXCERPT 500 staff is not supported', 'WL-5', 'UNCONFIRMED-REASON'), firstEvidenceIds: ['WL-5'], notes: [] } }],
    ['c4', { state: 'queued' }],
    ['c5', { state: 'final', result: result(c5, 'Skipped') }],
    ['c6', { state: 'final', result: result(c6, 'Unverified', { reason: 'Only DEC-015 (page:4816917) mentions load times.', citations: ['page:4816917', 'WL-5'] }) }],
  ]);
  return buildCheckView(run(), draft, { claims: [c1, c2, c3, c4, c5, c6], rejected: 0 }, slots);
}

test('mid-run: an unconfirmed Contradicted (waiting for its second check) never reaches the output', () => {
  const out = toolResult({ view: midRun(), evidence, pageTitle: 'Introducing Wardloom 3.0 (Draft)', currentPageVersion: 3, siteUrl: SITE });
  const json = JSON.stringify(out);
  assert.doesNotMatch(json, /UNCONFIRMED/);
  assert.equal(out.status, 'checking');
  assert.match(out.summary, /^Checking: 4 of 6 claims done; 1 sentence with a confirmed mistake so far\.$/);
  // The 500-staff sentence is still checking: not listed as a mistake at all.
  assert.ok(!out.mistakes.some((s) => s.sentence.includes('500 staff')));
  assert.equal(out.counts.stillChecking, 2); // sentences: the 500-staff one (verifying) and the CSV one (queued)
});

test('a confirmed mistake: both quotes with absolute links, page titles in the reason, the true half marked Supported', () => {
  const out = toolResult({ view: midRun(), evidence, pageTitle: 'Introducing Wardloom 3.0 (Draft)', currentPageVersion: 3, siteUrl: SITE });
  assert.equal(out.mistakes.length, 1);
  assert.deepEqual(out.mistakes[0].claims, [
    { claim: c1.text, verdict: 'Supported' },
    {
      claim: c2.text,
      verdict: 'Contradicted',
      reason: "WL-19 was closed as Won't Do (DEC-015: Staff limit per location for 3.0).",
      foundIn: { source: { title: "WL-19 Holiday pay rates (Won't Do)", url: `${SITE}/browse/WL-19` }, quote: 'Holiday pay multipliers are not applied' },
      confirmedBy: { source: { title: "WL-19 Holiday pay rates (Won't Do)", url: `${SITE}/browse/WL-19` }, quote: "closed as Won't Do" },
      secondCheck: 'confirmed with another quote',
    },
  ]);
  assert.deepEqual(out.unverified[0].claims[0], {
    claim: c6.text,
    verdict: 'Unverified',
    reason: 'Only DEC-015: Staff limit per location for 3.0 mentions load times.',
    lookedAt: [
      { title: 'DEC-015: Staff limit per location for 3.0', url: `${SITE}/wiki/pages/viewpage.action?pageId=4816917` },
      { title: 'WL-5 Staff limit 250', url: `${SITE}/browse/WL-5` },
    ],
  });
});

test('the hidden "analysis" field and internal ids never appear', () => {
  const json = JSON.stringify(toolResult({ view: midRun(), evidence, pageTitle: 'Draft', siteUrl: SITE }));
  assert.doesNotMatch(json, /analysis|SECRET/i);
  assert.doesNotMatch(json, /page:\d/, 'page ids are replaced by titles');
  assert.doesNotMatch(json, /rabc123456|712020/, 'no run id or account id');
});

test('done: one-line summary, opinions not listed, edited page flagged, long quotes cut for display', () => {
  const long = 'x'.repeat(TOOL_QUOTE_MAX_CHARS + 50);
  const slots = new Map<string, SlotState>([
    ['c3', { state: 'final', result: result(c3, 'Contradicted', { citations: ['WL-5'], firstPass: pass(long, 'WL-5'), secondCheck: pass('250 staff', 'page:4816917'), excerpt: { text: '250 staff', evidenceId: 'page:4816917' } }) }],
    ['c5', { state: 'final', result: result(c5, 'Skipped') }],
  ]);
  const view = buildCheckView(run(), draft, { claims: [c3, c5], rejected: 0 }, slots);
  const out = toolResult({ view, evidence, pageTitle: 'Draft', currentPageVersion: 4 });
  assert.equal(out.status, 'done');
  assert.equal(out.summary, '19 sentences checked against release 3.0: 1 sentence with mistakes, 0 unverified, 0 OK, 1 opinion (not checked), 17 with no checkable claim. The page has been edited since this check.');
  assert.equal(out.pageChangedSinceCheck, true);
  const q = out.mistakes[0].claims[0].foundIn!.quote;
  assert.equal(q.length, TOOL_QUOTE_MAX_CHARS);
  assert.ok(q.endsWith('…'));
  // No site URL known: links stay relative rather than being guessed.
  assert.equal(out.mistakes[0].claims[0].confirmedBy!.source.url, '/wiki/pages/viewpage.action?pageId=4816917');
  assert.ok(!JSON.stringify(out).includes('love most'), 'opinions are not listed');
});

test('error and extracting states', () => {
  const err = toolResult({ view: buildCheckView(run({ status: 'error', error: 'This page has 75 claims to check.' }), draft, undefined, new Map()), evidence, pageTitle: 'Draft' });
  assert.equal(err.status, 'error');
  assert.equal(err.summary, 'The check could not be completed: This page has 75 claims to check.');
  const ext = toolResult({ view: buildCheckView(run(), draft, undefined, new Map()), evidence, pageTitle: 'Draft' });
  assert.equal(ext.status, 'checking');
  assert.equal(ext.summary, 'Checking: finding the claims on the page.');
});

test('pageForAction: the viewed page wins; otherwise a page id or a full Confluence page link', async () => {
  const { pageForAction } = await import('./tool');
  const onPage = { confluence: { resourceType: 'page', contentId: '4816917', url: 'https://example.atlassian.net/wiki/spaces/SHIFT/pages/4816917/Draft' } };
  assert.deepEqual(pageForAction('999', onPage), { pageId: '4816917', from: 'context', siteUrl: 'https://example.atlassian.net' });
  assert.deepEqual(pageForAction(undefined, onPage), { pageId: '4816917', from: 'context', siteUrl: 'https://example.atlassian.net' });
  assert.deepEqual(pageForAction(' 4915201 ', undefined), { pageId: '4915201', from: 'input' });
  assert.deepEqual(pageForAction('https://example.atlassian.net/wiki/spaces/SHIFT/pages/4915201/Introducing+Wardloom', {}), { pageId: '4915201', from: 'input', siteUrl: 'https://example.atlassian.net' });
  assert.deepEqual(pageForAction('https://example.atlassian.net/wiki/pages/viewpage.action?pageId=4915201', {}), { pageId: '4915201', from: 'input', siteUrl: 'https://example.atlassian.net' });
  for (const bad of [undefined, '', 'the draft', 'https://example.atlassian.net/wiki/x/AbCd', 'https://evil.example/pages/123', '12a', '1'.repeat(21), { id: 1 }]) {
    assert.ok('missing' in pageForAction(bad, undefined), JSON.stringify(bad));
  }
  assert.match((pageForAction(undefined, { confluence: { resourceType: 'blogpost', contentId: '5' } }) as { missing: string }).missing, /not on this kind of content/);
});

test('page input: backticks, quotes, Markdown links and brackets around a link or id are removed', async () => {
  const { cleanPageInput, pageForAction } = await import('./tool');
  const url = 'https://example.atlassian.net/wiki/spaces/SHIFT/pages/4915201/Introducing+Wardloom';
  for (const wrapped of [
    `\`${url}\``, `\`\`${url}\`\``, `\`\`\`${url}\`\`\``, `\`\`\` ${url} \`\``, `\`\`\`
${url}
\`\`\``, `"${url}"`, `'${url}'`, `“${url}”`,
    `<${url}>`, `[Introducing Wardloom](${url})`, `\`[Draft](${url})\``, `**${url}**`, `${url}.`, ` (${url}) `,
  ]) {
    assert.equal(cleanPageInput(wrapped), url, JSON.stringify(wrapped));
    assert.deepEqual(pageForAction(wrapped, undefined), { pageId: '4915201', from: 'input', siteUrl: 'https://example.atlassian.net' }, JSON.stringify(wrapped));
  }
  for (const wrapped of ['`4915201`', '"4915201"', '``` 4915201 ``', '**4915201**', '4915201.']) {
    assert.deepEqual(pageForAction(wrapped, undefined), { pageId: '4915201', from: 'input' }, wrapped);
  }
  // Formatting is removed only at the ends; the rest must still be an id or a page link.
  for (const bad of ['`page`', '``` page ``', '"the draft"', '`https://example.atlassian.net/wiki/x/AbCd`']) {
    assert.ok('missing' in pageForAction(bad, undefined), bad);
  }
  // The viewed page still wins over any input, formatted or not.
  assert.equal((pageForAction('``` page ``', { confluence: { resourceType: 'page', contentId: '77' } }) as { pageId: string }).pageId, '77');
});

// --- Same quote twice (the second check confirmed with the first pass's own excerpt) -------------------

function contradicted(firstText: string, firstId: string, secondText: string, secondId: string) {
  const slots = new Map<string, SlotState>([
    ['c3', { state: 'final', result: result(c3, 'Contradicted', { citations: [firstId], firstPass: pass(firstText, firstId), secondCheck: pass(secondText, secondId), excerpt: { text: secondText, evidenceId: secondId } }) }],
  ]);
  const view = buildCheckView(run(), draft, { claims: [c3], rejected: 0 }, slots);
  return view.sentences.find((s) => s.claims.length)!.claims[0];
}

test('view: the same excerpt from the same source is shown once, marked as confirmed by the second check', () => {
  const quote = 'At 500 staff, p95 was above 6 s.';
  const same = contradicted(quote, 'WL-5', quote, 'WL-5');
  assert.deepEqual(same.found, { text: quote, evidenceId: 'WL-5' });
  assert.equal(same.confirmed, undefined);
  assert.equal(same.confirmedSame, true);
  // Typography and a final full stop do not make it "different".
  const typo = contradicted("Closed as Won't Do.", 'WL-19', 'Closed as Won’t   Do', 'WL-19');
  assert.equal(typo.confirmedSame, true);
  assert.equal(typo.confirmed, undefined);
});

test('view: a different source, or a different quote, keeps both excerpts', () => {
  const otherSource = contradicted('The supported limit is 250 staff', 'WL-5', 'The supported limit is 250 staff', 'page:4816917');
  assert.equal(otherSource.confirmedSame, undefined);
  assert.deepEqual(otherSource.confirmed, { text: 'The supported limit is 250 staff', evidenceId: 'page:4816917' });
  const otherQuote = contradicted('At 500 staff, p95 was above 6 s.', 'WL-5', 'p95 load time 1.8 s', 'WL-5');
  assert.equal(otherQuote.confirmedSame, undefined);
  assert.equal(otherQuote.confirmed?.text, 'p95 load time 1.8 s');
});

test('tool output: a same-quote confirmation is one quote plus "confirmed with the same quote"', () => {
  const quote = 'At 500 staff, p95 was above 6 s.';
  const slots = new Map<string, SlotState>([
    ['c3', { state: 'final', result: result(c3, 'Contradicted', { citations: ['WL-5'], firstPass: pass(quote, 'WL-5'), secondCheck: pass(quote, 'WL-5'), excerpt: { text: quote, evidenceId: 'WL-5' } }) }],
  ]);
  const out = toolResult({ view: buildCheckView(run(), draft, { claims: [c3], rejected: 0 }, slots), evidence, pageTitle: 'Draft', siteUrl: SITE });
  const c = out.mistakes[0].claims[0];
  assert.deepEqual(c.foundIn, { source: { title: 'WL-5 Staff limit 250', url: `${SITE}/browse/WL-5` }, quote });
  assert.equal(c.confirmedBy, undefined);
  assert.equal(c.secondCheck, 'confirmed with the same quote');
  assert.equal(JSON.stringify(out).split(quote).length - 1, 1, 'the quote appears once');
});
