import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { reasonParts } from './reason';

const known = {
  'page:4849665': { label: 'DEC-012: Calendar sync moves to 3.1', href: '/wiki/pages/viewpage.action?pageId=4849665' },
  'page:4816917': { label: 'DEC-015: Staff limit per location for 3.0', href: '/wiki/pages/viewpage.action?pageId=4816917' },
  'page:77': { label: 'Release plan', href: '/wiki/pages/viewpage.action?pageId=77' },
  'WL-120': { label: 'WL-120 Two-way calendar sync', href: '/browse/WL-120' },
  'version:3.0': { label: 'Release 3.0 (2026-12-02)' },
};

test('a known page id becomes its own part (shown as the page title with a link)', () => {
  assert.deepEqual(reasonParts('Two-way sync was moved to 3.1 (page:4849665).', known), [
    { text: 'Two-way sync was moved to 3.1 (' },
    { evidenceId: 'page:4849665' },
    { text: ').' },
  ]);
});

test('an unknown page id stays in the text as written', () => {
  assert.deepEqual(reasonParts('See page:999 for details.', known), [{ text: 'See page:999 for details.' }]);
});

test('issue keys and version ids are left unchanged, even when they are known', () => {
  const reason = 'WL-120 was removed from version:3.0 and moved to 3.1.';
  assert.deepEqual(reasonParts(reason, known), [{ text: reason }]);
});

test('several ids, known and unknown, at the start and end of a reason', () => {
  assert.deepEqual(reasonParts('page:4849665 and page:12 agree with WL-120, per page:4849665', known), [
    { evidenceId: 'page:4849665' },
    { text: ' and page:12 agree with WL-120, per ' },
    { evidenceId: 'page:4849665' },
  ]);
});

test('a longer number is not matched by its prefix, and plain text is one part', () => {
  assert.deepEqual(reasonParts('page:48496650 is another page.', known), [{ text: 'page:48496650 is another page.' }]);
  assert.deepEqual(reasonParts('Release 3.0 is planned for December 2.', known), [{ text: 'Release 3.0 is planned for December 2.' }]);
  assert.deepEqual(reasonParts('', known), []);
});

// --- The "DEC-015 (DEC-015: ...)" repeat -----------------------------------------------------------------

test('"NAME (page:id)" whose title starts with NAME shows the title once (live-demo C08 reason)', () => {
  assert.deepEqual(reasonParts('WL-5 and DEC-015 (page:4816917) state that the supported limit is 250 staff.', known), [
    { text: 'WL-5 and ' },
    { evidenceId: 'page:4816917' },
    { text: ' state that the supported limit is 250 staff.' },
  ]);
});

test('"page:id (NAME)" whose title starts with NAME also shows the title once', () => {
  assert.deepEqual(reasonParts('page:4816917 (DEC-015) sets the limit at 250.', known), [
    { evidenceId: 'page:4816917' },
    { text: ' sets the limit at 250.' },
  ]);
});

test('the name match ignores case but needs a whole word', () => {
  assert.deepEqual(reasonParts('dec-015 (page:4816917) says 250.', known), [{ evidenceId: 'page:4816917' }, { text: ' says 250.' }]);
  // "DEC-01" is only a prefix of "DEC-015": not the same name, so the brackets stay.
  assert.deepEqual(reasonParts('DEC-01 (page:4816917) says 250.', known), [
    { text: 'DEC-01 (' },
    { evidenceId: 'page:4816917' },
    { text: ') says 250.' },
  ]);
});

test('a name that is not the start of the title keeps its brackets', () => {
  assert.deepEqual(reasonParts('WL-123 (page:4816917) measured 500 staff.', known), [
    { text: 'WL-123 (' },
    { evidenceId: 'page:4816917' },
    { text: ') measured 500 staff.' },
  ]);
  assert.deepEqual(reasonParts('page:4816917 (WL-123) agrees.', known), [{ evidenceId: 'page:4816917' }, { text: ' (WL-123) agrees.' }]);
});

test('brackets around the id with more text inside are left alone', () => {
  assert.deepEqual(reasonParts('DEC-015 (page:4816917, section 2) says 250.', known), [
    { text: 'DEC-015 (' },
    { evidenceId: 'page:4816917' },
    { text: ', section 2) says 250.' },
  ]);
});

test('the same page cited twice in one reason, once with its name', () => {
  assert.deepEqual(reasonParts('DEC-015 (page:4816917) caps it; page:4816917 also lists 100 in 2.x.', known), [
    { evidenceId: 'page:4816917' },
    { text: ' caps it; ' },
    { evidenceId: 'page:4816917' },
    { text: ' also lists 100 in 2.x.' },
  ]);
});

test('the module imports nothing (the panel frontend bundles it)', () => {
  const source = readFileSync(join(__dirname, 'reason.ts'), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /\brequire\(/);
});

test('reasonText: plain text with page titles, the name not repeated', async () => {
  const { reasonText } = await import('./reason');
  assert.equal(reasonText('WL-5 and DEC-015 (page:4816917) state 250.', known), 'WL-5 and DEC-015: Staff limit per location for 3.0 state 250.');
  assert.equal(reasonText('Moved to 3.1 (page:4849665); see page:999.', known), 'Moved to 3.1 (DEC-012: Calendar sync moves to 3.1); see page:999.');
  assert.equal(reasonText('', known), '');
});
