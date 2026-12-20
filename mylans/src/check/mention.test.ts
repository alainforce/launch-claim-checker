// A draft with @mentions, end to end through the same text the product uses everywhere: readPage
// (storage format -> text, mentions -> "@user") gives page.text, the start resolver stores it as
// snapshot.pageText, the worker extracts from it (quotes are checked against its sections), and the panel
// builds its rows and offsets from it. One converted text, so quotes and rows line up.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountIdFromContext, buildCheckView, type CheckRun, type SlotState } from '@lans/check';
import { extractClaims, type ClaimResult, type LlmMessage } from '@lans/engine';
import { readPage, type Requester } from '@lans/live';

const STORAGE =
  '<h1>Launch</h1><p>Intro: Wardloom 3.0 is out.</p>' +
  '<h2>Sync</h2><p>Two-way sync ships in 3.0, reviewed by <ac:link><ri:user ri:account-id="acc-9" /></ac:link>. ' +
  'Ask <ac:link><ri:user ri:account-id="acc-8" /><ac:plain-text-link-body><![CDATA[Grace Hopper]]></ac:plain-text-link-body></ac:link> for SSO details. ' +
  'SAML single sign-on ships too.</p>';

const req: Requester = async (_p, path) =>
  path === '/wiki/api/v2/pages/42?body-format=storage'
    ? { status: 200, json: { id: '42', title: 'Launch draft', version: { number: 5 }, authorId: 'acc-7', body: { storage: { value: STORAGE } } } }
    : { status: 404, json: {} };

/** Claims the fake model "finds" in every part; the code check keeps only quotes that are in that part. */
const CANDIDATES = [
  'Wardloom 3.0 is out',
  'Two-way sync ships in 3.0, reviewed by @user',
  'Ask Grace Hopper for SSO details', // the name as the writer saw it in the editor: not in the converted text
  'Ask @user for SSO details',
  'SAML single sign-on ships too.',
];

test('@mentions in the checked draft: extraction input, quote check and panel rows use the same converted text', async () => {
  const page = await readPage(req, '42');
  assert.equal(page.text, '# Launch\n\nIntro: Wardloom 3.0 is out.\n\n## Sync\n\nTwo-way sync ships in 3.0, reviewed by @user. Ask @user for SSO details. SAML single sign-on ships too.');
  assert.doesNotMatch(page.text, /acc-|Grace|Hopper/);

  // Extraction (section-wise) on exactly the stored text.
  const parts: string[] = [];
  const llm = async (messages: LlmMessage[]) => {
    const part = /<document(?:-\d+)?>\n([\s\S]*)\n<\/document(?:-\d+)?>$/.exec(messages[1].content)![1];
    parts.push(part);
    return JSON.stringify({ claims: CANDIDATES.map((q) => ({ text: q, quote: q, type: 'fact' })) });
  };
  const snapshotPageText = page.text; // what startCheck stores and every later step reads
  const { claims, rejected } = await extractClaims(snapshotPageText, llm, { title: page.title });

  assert.equal(parts.length, 2);
  for (const part of parts) {
    assert.ok(snapshotPageText.includes(part), 'each prompt carries a slice of the stored text');
    assert.doesNotMatch(part, /acc-|Grace/);
  }
  assert.deepEqual(claims.map((c) => c.quote), ['Wardloom 3.0 is out', 'Two-way sync ships in 3.0, reviewed by @user', 'Ask @user for SSO details', 'SAML single sign-on ships too.']);
  for (const c of claims) assert.equal(snapshotPageText.slice(c.start, c.start + c.quote.length), c.quote, c.id);
  assert.ok(rejected.some((r) => r.quote === 'Ask Grace Hopper for SSO details' && /not found/.test(r.reason)));

  // Panel rows from the same text: each row's offsets select its own text, and each claim sits in its row.
  const run: CheckRun = {
    formatVersion: 1, runId: 'rabc123456', promptVersion: 3, accountId: accountIdFromContext({ accountId: '712020:aaaa' }), pageId: '42',
    pageVersion: 5, pageTitle: page.title, projectKey: 'WL', release: '3.0', createdAt: '2026-11-18T11:50:00Z', status: 'judging', snapshotChunks: 1, notes: [],
  };
  const done = (c: (typeof claims)[number]): ClaimResult => ({ claimId: c.id, text: c.text, quote: c.quote, start: c.start, claimType: c.type, verdict: 'Supported', reason: 'ok', citations: [], notes: [] });
  const slots = new Map<string, SlotState>(claims.map((c) => [c.id, { state: 'final', result: done(c) }]));
  const view = buildCheckView(run, snapshotPageText, { claims, rejected: rejected.length }, slots);

  assert.equal(view.status, 'done');
  assert.equal(view.outside.length, 0);
  for (const row of view.sentences) assert.equal(snapshotPageText.slice(row.start, row.start + row.text.length), row.text);
  const rows = view.sentences.filter((s) => s.claims.length).map((s) => [s.text, s.claims.map((c) => c.id)]);
  assert.deepEqual(rows, [
    ['Intro: Wardloom 3.0 is out.', ['c1']],
    ['Two-way sync ships in 3.0, reviewed by @user.', ['c2']],
    ['Ask @user for SSO details.', ['c3']],
    ['SAML single sign-on ships too.', ['c4']],
  ]);
});
