import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MarkupError, textToAdf, textToStorage } from './markup';
import { fixtures } from './fixtures';

test('ADF: paragraphs per block, hard breaks for single newlines', () => {
  assert.deepEqual(textToAdf('First line\nsecond line\n\nNext paragraph.'), {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'First line' }, { type: 'hardBreak' }, { type: 'text', text: 'second line' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Next paragraph.' }] },
    ],
  });
});

test('ADF: empty text means no description', () => {
  assert.equal(textToAdf(null), null);
  assert.equal(textToAdf('  '), null);
});

test('ADF keeps text exactly (no escaping: ADF text is JSON)', () => {
  const doc = textToAdf("Closed as Won't Do for 3.0; <b> & co.")!;
  assert.deepEqual(doc.content[0].content, [{ type: 'text', text: "Closed as Won't Do for 3.0; <b> & co." }]);
});

test('storage: headings, paragraphs, escaping', () => {
  assert.equal(
    textToStorage('# Title\n\n## Section\n\nA & B < C\nnext line'),
    '<h1>Title</h1><h2>Section</h2><p>A &amp; B &lt; C<br />next line</p>',
  );
});

test('unsupported markup fails loudly', () => {
  for (const t of ['- item', '1. item', '| a | b |', 'use `code`', 'very **bold**', '[link](x)', '> quote']) {
    assert.throws(() => textToStorage(t), MarkupError, t);
  }
  assert.throws(() => textToAdf('# Heading in a Jira description'), MarkupError);
  assert.throws(() => textToStorage('#### Too deep'), MarkupError);
});

test('every fixture text converts', () => {
  assert.doesNotThrow(() => textToStorage(fixtures.draft.body, 'draft'));
  for (const p of fixtures.pages.pages) assert.doesNotThrow(() => textToStorage(p.body, p.id));
  for (const i of fixtures.release.issues) assert.doesNotThrow(() => textToAdf(i.fields.description, i.key));
});

test('the draft converts to the expected structure', () => {
  const storage = textToStorage(fixtures.draft.body, 'draft');
  assert.ok(storage.startsWith('<h1>Introducing Wardloom 3.0</h1><p>Scheduling a busy clinic'));
  assert.equal(storage.match(/<h2>/g)?.length, 7);
  assert.ok(storage.includes("<p>Wardloom 3.0 adds SAML single sign-on, plus automatic user provisioning with SCIM.</p>"));
});
