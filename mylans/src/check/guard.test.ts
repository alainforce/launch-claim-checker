// Guard for the identity rule: the account id used for storage keys comes from the invocation context,
// never from a frontend payload. (@lans/check also enforces this in the types: per-user keys need a
// ContextAccountId, which only accountIdFromContext() makes.) This test scans all app sources.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(__dirname, '..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(name) && !name.endsWith('.test.ts') ? [p] : [];
  });
}

test('no code reads an account id from a payload', () => {
  const offenders: string[] = [];
  for (const file of sources(SRC)) {
    readFileSync(file, 'utf8').split('\n').forEach((line, n) => {
      if (/payload\??\.\s*accountId|payload\??\.\[\s*['"]accountId|payload\s*\[\s*['"]accountId|accountId\s*:\s*payload/.test(line)) {
        offenders.push(`${relative(SRC, file)}:${n + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, []);
});

test('accountIdFromContext is only ever given the invocation context', () => {
  const calls: string[] = [];
  for (const file of sources(SRC)) {
    for (const m of readFileSync(file, 'utf8').matchAll(/accountIdFromContext\(([^)]*)\)/g)) calls.push(`${relative(SRC, file)}: ${m[1].trim()}`);
  }
  assert.ok(calls.length > 0, 'expected the resolvers to use accountIdFromContext');
  for (const c of calls) assert.match(c, /: context$/, c);
});

test('the frontend never sends an account id', () => {
  for (const file of sources(join(SRC, 'frontend'))) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /accountId/, relative(SRC, file));
  }
});
