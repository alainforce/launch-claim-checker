import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { groupClaimsBySentence, sentenceVerdict, splitSentences } from './sentences';

const FIXTURES = join(__dirname, '../../../fixtures/demo');
const draft = JSON.parse(readFileSync(join(FIXTURES, 'launch-draft.json'), 'utf8')).body as string;
const expected = JSON.parse(readFileSync(join(FIXTURES, 'expected.json'), 'utf8')) as {
  sentences: { id: string; text: string }[];
  claims: { id: string; quote: string }[];
};

test('the demo draft splits into exactly the 19 hand-labelled sentences (plus its headings)', () => {
  const spans = splitSentences(draft);
  assert.deepEqual(spans.filter((s) => !s.heading).map((s) => s.text), expected.sentences.map((s) => s.text));
  assert.equal(spans.filter((s) => s.heading).length, 8);
  for (const s of spans) assert.equal(draft.slice(s.start, s.end), s.text);
});

test('every expected claim quote falls inside one non-heading sentence', () => {
  const spans = splitSentences(draft);
  for (const c of expected.claims) {
    const at = draft.indexOf(c.quote);
    const hit = spans.filter((s) => at >= s.start && at < s.end);
    assert.equal(hit.length, 1, c.id);
    assert.equal(hit[0].heading, false, c.id);
  }
});

test('versions, decimals, abbreviations and initials do not end a sentence', () => {
  const t = 'Wardloom 3.0 ships e.g. SAML and 2.x fixes. Loads in 0.9 s vs. 1.8 s before! Built by J. Smith? Yes.';
  assert.deepEqual(splitSentences(t).map((s) => s.text), [
    'Wardloom 3.0 ships e.g. SAML and 2.x fixes.',
    'Loads in 0.9 s vs. 1.8 s before!',
    'Built by J. Smith?',
    'Yes.',
  ]);
});

test('closing quotes stay with their sentence; line breaks and list items are boundaries', () => {
  const t = 'He said "it ships." Then left\n- first item\n- second item';
  assert.deepEqual(splitSentences(t).map((s) => s.text), ['He said "it ships."', 'Then left', '- first item', '- second item']);
});

test('claims are grouped by the sentence containing their start; the roll-up follows the ground-truth rule', () => {
  const text = 'A ships and B ships. C is fast.';
  const spans = splitSentences(text);
  const { groups, outside } = groupClaimsBySentence(spans, [
    { id: 'c2', start: 11 },
    { id: 'c1', start: 0 },
    { id: 'c3', start: 21 },
    { id: 'c9', start: 99 },
  ]);
  assert.deepEqual(groups.map((g) => g.claims.map((c) => c.id)), [['c1', 'c2'], ['c3']]);
  assert.deepEqual(outside.map((c) => c.id), ['c9']);
  assert.equal(sentenceVerdict(['Supported', 'Contradicted']), 'has-mistake');
  assert.equal(sentenceVerdict(['Unverified', 'Error']), 'error');
  assert.equal(sentenceVerdict(['Supported', 'Unverified']), 'unverified');
  assert.equal(sentenceVerdict(['Supported', 'Skipped']), 'OK');
});
