// Guard for CLAUDE.md "the engine is pure": no file in src/engine may import Forge packages
// or reach outside the engine folder (config, adapters, resolvers).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ENGINE_DIR = __dirname;

test('src/engine has no Forge imports and no imports from outside the engine', () => {
  const offenders: string[] = [];
  for (const file of readdirSync(ENGINE_DIR)) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
    const source = readFileSync(join(ENGINE_DIR, file), 'utf8');
    for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      if (spec.startsWith('@forge/') || spec.startsWith('..')) offenders.push(`${file}: ${spec}`);
    }
  }
  assert.deepEqual(offenders, []);
});
