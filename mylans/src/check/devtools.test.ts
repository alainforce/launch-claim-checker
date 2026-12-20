// The "Measure read time (development only)" button must never appear outside development, and its
// resolver must refuse there even if called directly. This test registers the REAL panel resolvers with a
// fake router and calls them under each environment type. (diagnosticsEnabled itself is tested in
// @lans/check: true only for DEVELOPMENT.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineCheckResolvers } from './resolvers';

type Handler = (req: { payload: unknown; context: unknown }) => Promise<unknown>;

function resolversIn(environmentType: unknown): Record<string, Handler> {
  const defs: Record<string, Handler> = {};
  defineCheckResolvers({ define: ((name: string, fn: Handler) => void (defs[name] = fn)) as never }, () => environmentType);
  return defs;
}

// A signed-in user on a page, with a valid project and release: only the environment can stop the call.
const context = { accountId: 'abc123:4567-89ab', extension: { content: { id: '4816917' } } };
const payload = { projectKey: 'WL', release: '3.0' };

const NOT_DEVELOPMENT = ['PRODUCTION', 'production', 'STAGING', 'staging', undefined, null, '', 'DEV', 'DEVELOPMENT-ish', 42];

test('outside development the panel is told to hide the button', async () => {
  for (const env of NOT_DEVELOPMENT) {
    assert.deepEqual(await resolversIn(env).devTools({ payload: {}, context }), { enabled: false }, String(env));
  }
});

test('outside development the measurement refuses before reading anything', async () => {
  for (const env of NOT_DEVELOPMENT) {
    // Any Jira/Confluence read would fail here (no Forge runtime): the answer must be the refusal itself.
    assert.deepEqual(await resolversIn(env).devMeasureRead({ payload, context }), { error: 'Not available here.' }, String(env));
  }
});

test('in development the panel is told to show the button', async () => {
  assert.deepEqual(await resolversIn('DEVELOPMENT').devTools({ payload: {}, context }), { enabled: true });
});

test('the panel shows the button only when the devTools resolver says so', () => {
  const panel = readFileSync(join(__dirname, '..', 'frontend', 'index.tsx'), 'utf8');
  // The state starts false and is set only from the resolver's answer.
  assert.match(panel, /const \[devTools, setDevTools\] = useState\(false\);/);
  assert.deepEqual(panel.match(/setDevTools\([^)]*\)/g), ['setDevTools(!!d.enabled)']);
  assert.match(panel, /call<\{ enabled\?: boolean \}>\('devTools'\)\.then\(\(d\) => setDevTools\(!!d\.enabled\)\)/);
  // The button and the measurement call sit inside the {devTools && (...)} block.
  const block = /\{devTools && \(([\s\S]*?)\n {6}\)\}/.exec(panel)?.[1] ?? '';
  assert.match(block, /Measure read time \(development only\)/);
  assert.equal(panel.split('Measure read time').length - 1, 1, 'the label appears once, inside the block');
  assert.equal((panel.match(/'devMeasureRead'/g) ?? []).length, 1);
  assert.match(block, /onClick=\{\(\) => void measure\(\)\}/);
});

test('the panel shows a same-quote confirmation once, labelled Evidence', () => {
  const panel = readFileSync(join(__dirname, '..', 'frontend', 'index.tsx'), 'utf8');
  assert.match(panel, /label=\{claim\.confirmedSame \? 'Evidence' : 'Found in'\}/);
  assert.match(panel, /\{claim\.confirmedSame && <Text size="small">Confirmed by an independent second check\.<\/Text>\}/);
  assert.match(panel, /\{claim\.confirmed && <Excerpt label="Confirmed by"/);
});
