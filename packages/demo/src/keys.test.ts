import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findKeys, KeyMappingError, rewriteKeys } from './keys';

const MAP = { 'WL-12': 'WL-3', 'WL-120': 'WL-19', 'WL-119': 'WL-18' };

test('rewrites whole keys only, in one pass', () => {
  assert.equal(rewriteKeys('See WL-120 and WL-12, not WL-119.', 'WL', MAP), 'See WL-19 and WL-3, not WL-18.');
  // One pass: WL-12 -> WL-3 must not then be rewritten again even if WL-3 were in the map.
  assert.equal(rewriteKeys('WL-12', 'WL', { 'WL-12': 'WL-120', 'WL-120': 'WL-999' }), 'WL-120');
});

test('WL-12 never matches inside WL-120 or a longer project key', () => {
  assert.deepEqual(findKeys('WL-120 XWL-12 WL-12', 'WL'), ['WL-120', 'WL-12']);
  assert.equal(rewriteKeys('(WL-120)', 'WL', MAP), '(WL-19)');
});

test('a key missing from the mapping fails loudly', () => {
  assert.throws(() => rewriteKeys('See WL-121.', 'WL', MAP), (e: unknown) => e instanceof KeyMappingError && /WL-121/.test(e.message));
});

test('key-like text that is not a whole key fails loudly', () => {
  assert.throws(() => rewriteKeys('See WL-120a.', 'WL', MAP), KeyMappingError);
  assert.throws(() => rewriteKeys('See WL-12_b.', 'WL', MAP), KeyMappingError);
});

test('other prefixes such as DEC-012 are left alone', () => {
  assert.equal(rewriteKeys('DEC-012 (WL-120)', 'WL', MAP), 'DEC-012 (WL-19)');
});
