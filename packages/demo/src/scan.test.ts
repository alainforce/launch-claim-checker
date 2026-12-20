import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueNumber, KeyScanError, scanIssueKeys } from './scan';

/** A fake Jira: bulk fetch returns only the keys that exist. */
function fakeJira(numbers: number[]) {
  const existing = new Set(numbers.map((n) => `WL-${n}`));
  const calls: string[][] = [];
  const fetchBatch = async (keys: string[]) => {
    calls.push(keys);
    return keys.filter((k) => existing.has(k)).map((key) => ({ key }));
  };
  return { fetchBatch, calls };
}
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const numbers = (issues: { key: string }[]) => issues.map((i) => issueNumber(i.key, 'WL'));

test('contiguous keys: all found, stops after two empty batches', async () => {
  const jira = fakeJira(range(1, 42));
  const found = await scanIssueKeys('WL', jira.fetchBatch);
  assert.deepEqual(numbers(found), range(1, 42));
  assert.equal(jira.calls.length, 3); // 1-100 (42 found), 101-200 empty, 201-300 empty
});

test('a gap inside a batch hides nothing', async () => {
  const jira = fakeJira([...range(1, 10), ...range(20, 42)]);
  assert.deepEqual(numbers(await scanIssueKeys('WL', jira.fetchBatch)), [...range(1, 10), ...range(20, 42)]);
});

test('a whole empty batch (gap of 100+) does not stop the scan', async () => {
  const jira = fakeJira([...range(1, 10), ...range(250, 260)]); // 101-200 is entirely empty
  assert.deepEqual(numbers(await scanIssueKeys('WL', jira.fetchBatch)), [...range(1, 10), ...range(250, 260)]);
});

test('a gap longer than two batches is still covered when the highest key is known', async () => {
  const jira = fakeJira([...range(1, 10), 520]);
  // Without the hint, 101-300 empty -> stop, and WL-520 would be missed:
  assert.deepEqual(numbers(await scanIssueKeys('WL', fakeJira([...range(1, 10), 520]).fetchBatch)), range(1, 10));
  // With the highest key from search, the scan reaches it:
  assert.deepEqual(numbers(await scanIssueKeys('WL', jira.fetchBatch, { minUpper: 520 })), [...range(1, 10), 520]);
});

test('an empty project scans two batches and returns nothing', async () => {
  const jira = fakeJira([]);
  assert.deepEqual(await scanIssueKeys('WL', jira.fetchBatch), []);
  assert.equal(jira.calls.length, 2);
});

test('hard limit stops a runaway scan', async () => {
  const everything = async (keys: string[]) => keys.map((key) => ({ key }));
  await assert.rejects(scanIssueKeys('WL', everything, { maxNumber: 300 }), KeyScanError);
});

test('issueNumber only accepts keys of this project', () => {
  assert.equal(issueNumber('WL-42', 'WL'), 42);
  assert.equal(issueNumber('XWL-42', 'WL'), null);
  assert.equal(issueNumber('WL-42a', 'WL'), null);
});
