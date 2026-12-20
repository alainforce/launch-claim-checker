// The daily limit lives in ONE place: @lans/check's DAILY_CHECK_LIMIT, overridden per environment by the
// LANS_DAILY_CHECK_LIMIT variable (development 20, production 5). The panel shows what the resolver sends
// (quotaStatus); this guard stops a number from being hard-coded again (the Re-check text once said "20").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8');

test('the panel hard-codes no daily limit; the resolver reads it from the environment variable only', () => {
  const panel = read('frontend/index.tsx');
  assert.doesNotMatch(panel, /today's \d|\d+ (new )?checks? (left|per day|a day)/, 'panel text with a number');
  assert.match(panel, /call<QuotaInfo[^>]*>\('quotaStatus'\)/);

  const resolvers = read('check/service.ts'); // the start path and quotaStatus, shared by all surfaces
  const code = resolvers.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''); // comments may name the constant
  assert.match(code, /dailyCheckLimit\(process\.env\.LANS_DAILY_CHECK_LIMIT\)/);
  assert.doesNotMatch(code, /\bDAILY_CHECK_LIMIT\b/, 'the resolver never uses the constant directly (only via dailyCheckLimit)');
  assert.equal((resolvers.match(/currentDailyLimit\(\)/g) ?? []).length >= 2, true, 'startCheck and quotaStatus use the same limit');
});
