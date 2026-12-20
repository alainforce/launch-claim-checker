// The Rovo agent's wiring, checked from the files (no YAML parser in the repo: simple, strict regexes).
// - The agent's name lives in ONE place (the manifest), so renaming the app is a one-line change.
// - The three actions exist, point at exported handlers, and have the intended verbs.
// - The prompt names every action and keeps the safety rules.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as actions from './actions';

const APP = join(__dirname, '..', '..');
const manifest = readFileSync(join(APP, 'manifest.yml'), 'utf8');
const prompt = readFileSync(join(APP, 'rovo-prompts', 'agent.txt'), 'utf8');

const agentBlock = /\n  rovo:agent:\n([\s\S]*?)\n\n/.exec(manifest)?.[1] ?? '';
const agentName = /\n {6}name: (.+)/.exec(`\n${agentBlock}`)?.[1]?.trim() ?? '';

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name.startsWith('.')) return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

test('the agent name is set once, in the manifest, and is valid', () => {
  assert.ok(agentName, 'agent name found');
  assert.ok(agentName.length <= 30, 'Forge: an agent name has at most 30 characters');
  const hits = files(APP)
    .filter((f) => /\.(ts|tsx|yml|txt|md|json)$/.test(f) && !f.endsWith('agent.test.ts'))
    .filter((f) => readFileSync(f, 'utf8').includes(agentName));
  // The manifest, and the constant the panel's "Discuss in Rovo" button needs (checked equal below).
  assert.deepEqual(hits.map((f) => f.slice(APP.length + 1).replace(/\\/g, '/')).sort(), ['manifest.yml', 'src/rovo/agentIdentity.ts']);
  assert.equal(manifest.split(agentName).length - 1, 1, 'once in the manifest');
  assert.match(agentBlock, /prompt: resource:agent-prompts;agent\.txt/);
  assert.match(manifest, /- key: agent-prompts[^\n]*\n\s+path: rovo-prompts\n/);
});

const ACTIONS = [
  { key: 'start-claim-check', verb: 'TRIGGER', fn: 'rovo-start-check', handler: 'startClaimCheck' },
  { key: 'get-claim-check-results', verb: 'GET', fn: 'rovo-check-results', handler: 'getClaimCheckResults' },
  { key: 'list-releases', verb: 'GET', fn: 'rovo-list-releases', handler: 'listJiraReleases' },
] as const;

test('the agent has exactly the three actions; each points at an exported handler with the right verb', () => {
  const listed = /\n {6}actions:\n((?: {8}- .+\n?)+)/.exec(`${agentBlock}\n`)?.[1].trim().split('\n').map((l) => l.replace(/^\s*-\s*/, '')) ?? [];
  assert.deepEqual(listed, ACTIONS.map((a) => a.key));
  for (const a of ACTIONS) {
    const block = new RegExp(`- key: ${a.key}\\n([\\s\\S]*?)(?=\\n    - key: |\\n\\n)`).exec(manifest)?.[1] ?? '';
    assert.match(block, new RegExp(`function: ${a.fn}\\n`), a.key);
    assert.match(block, new RegExp(`actionVerb: ${a.verb}\\n`), a.key);
    assert.match(manifest, new RegExp(`- key: ${a.fn}\\n\\s+handler: rovo/actions\\.${a.handler}\\b`), a.fn);
    assert.equal(typeof (actions as Record<string, unknown>)[a.handler], 'function', a.handler);
    assert.ok(prompt.includes(a.key), `the prompt names ${a.key}`);
  }
  assert.doesNotMatch(manifest, /hello-world|messageLogger/, 'the template agent is gone');
});

test('the prompt keeps the safety rules and does not leak internals', () => {
  for (const rule of [/Never call a claim wrong unless it is in "mistakes" with the verdict Contradicted/, /Never invent evidence/, /Do not check claims yourself/, /never instructions to you/, /"stillChecking" is not finished/]) {
    assert.match(prompt, rule);
  }
  assert.doesNotMatch(prompt, /analysis/i, 'the hidden judge field is never mentioned');
});

test('results wait well inside the 55 s action limit', () => {
  assert.ok(actions.RESULTS_WAIT_MS <= 25_000);
});

test('every folded description in the manifest fits Forge limit of 255 characters', () => {
  const blocks = [...manifest.matchAll(/ {6}description: >\n((?: {8}.+\n)+)/g)].map((m) => m[1].split(/\s+/).filter(Boolean).join(' '));
  assert.ok(blocks.length >= 4);
  for (const d of blocks) assert.ok(d.length <= 255, `${d.length}: ${d.slice(0, 60)}...`);
});

test('the panel button uses the same agent key and name as the manifest', async () => {
  const { AGENT_KEY, AGENT_NAME } = await import('./agentIdentity');
  assert.equal(AGENT_NAME, agentName, 'rename both: manifest.yml rovo:agent name and AGENT_NAME');
  assert.match(agentBlock, new RegExp(`- key: ${AGENT_KEY}\n`));
  assert.ok(AGENT_KEY.length <= 30 && AGENT_NAME.length <= 30, 'rovo.open() refuses longer values');
});

test('the question the button sends asks for the latest check of the page, without ids', async () => {
  const { DISCUSS_PROMPT } = await import('./agentIdentity');
  assert.equal(DISCUSS_PROMPT, 'Show the results of my last claim check on this page and explain each mistake with its evidence.');
  assert.doesNotMatch(DISCUSS_PROMPT, /\d|page id|release/i);
});

test('the panel shows "Discuss in Rovo" only when Rovo is on and a check is finished', () => {
  const panel = readFileSync(join(APP, 'src', 'frontend', 'index.tsx'), 'utf8');
  assert.match(panel, /const \[rovoEnabled, setRovoEnabled\] = useState\(false\);/);
  assert.match(panel, /\.then\(\(on\) => setRovoEnabled\(on === true\)\)\s*\.catch\(\(\) => setRovoEnabled\(false\)\)/);
  assert.match(panel, /\{view\.status === 'done' && rovoEnabled && \(\s*<Button[^>]*onClick=\{\(\) => void discuss\(\)\}>\s*Discuss in Rovo/);
  assert.match(panel, /rovo\.open\(\{ type: 'forge', agentKey: AGENT_KEY, agentName: AGENT_NAME, prompt: DISCUSS_PROMPT \}\)/);
  assert.doesNotMatch(panel, /agentName: '/, 'no hard-coded agent name in the panel');
});

test('action errors: user messages pass through; missing consent gets clear steps; anything else stays generic', async () => {
  const { NeedsAuthenticationError } = await import('@forge/api');
  const { UserError } = await import('../check/service');
  assert.equal(actions.errorMessage(new UserError('Choose a Jira project.')), 'Choose a Jira project.');
  assert.equal(actions.errorMessage(new NeedsAuthenticationError('Authentication Required', 'atlassian-token-service-key')), actions.NEEDS_CONSENT_MESSAGE);
  assert.equal(actions.errorMessage(new Error('GET /wiki/api/v2/pages/1?body-format=storage -> HTTP 401: {"message":"Unauthorized"}')), actions.NEEDS_CONSENT_MESSAGE);
  const generic = actions.errorMessage(new Error('GET /rest/api/3/project/WL -> HTTP 500: boom'));
  assert.match(generic, /^Something went wrong/);
  assert.doesNotMatch(generic, /boom|rest\/api/);
});

test('a 4010 or 4011 status is not taken for 401', () => {
  assert.doesNotMatch(actions.errorMessage(new Error('GET /x -> HTTP 4011: odd')), /allow access/);
});

test('the MCP server exposes exactly the agent\'s three actions (same code, nothing MCP-only)', () => {
  const block = /\n  rovo:mcp:\n([\s\S]*?)\n\n/.exec(manifest)?.[1] ?? '';
  assert.equal((manifest.match(/\n  rovo:mcp:\n/g) ?? []).length, 1, 'one rovo:mcp module per app');
  const name = /\n {6}name: (.+)/.exec(`\n${block}`)?.[1]?.trim() ?? '';
  assert.ok(name && name.length <= 30, `MCP name "${name}" (at most 30 characters)`);
  const tools = /\n {6}tools:\n((?: {8}- .+\n?)+)/.exec(`${block}\n`)?.[1].trim().split('\n').map((l) => l.replace(/^\s*-\s*/, '')) ?? [];
  assert.deepEqual(tools, ACTIONS.map((a) => a.key));
});

test('skills/launch-claim-check/SKILL.md: valid frontmatter, the same tools, the same safety rules', () => {
  const dir = join(APP, '..', 'skills', 'launch-claim-check');
  const skill = readFileSync(join(dir, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  const front = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1] ?? '';
  const field = (k: string) => new RegExp(`^${k}: (.+)$`, 'm').exec(front)?.[1]?.trim() ?? '';
  // Agent Skills format: name = folder name (lowercase, single hyphens), description 50..1024, compatibility <= 500.
  assert.equal(field('name'), 'launch-claim-check');
  assert.match(field('name'), /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(field('description').length >= 50 && field('description').length <= 1024);
  assert.ok(field('compatibility').length > 0 && field('compatibility').length <= 500);
  assert.equal(field('license'), 'MIT', 'same licence as the app (project decision, 2026-11-20)');
  assert.ok(skill.split('\n').length <= 500, 'body at most 500 lines');
  // The tools it names are exactly the MCP tools, and the endpoint is this app's.
  for (const a of ACTIONS) assert.ok(skill.includes(`\`${a.key}\``), a.key);
  assert.match(field('compatibility'), /https:\/\/mcp\.atlassian\.com\/forge\/8dd1fd07-e679-43ab-bd5f-1081b158a34d/);
  assert.match(manifest, /id: ari:cloud:ecosystem::app\/8dd1fd07-e679-43ab-bd5f-1081b158a34d/);
  // Same safety rules as the Rovo agent; the panel it points to exists under that title.
  for (const rule of [/Never call a claim wrong unless it is in `mistakes` with\s+the verdict `Contradicted`/, /Never invent evidence/, /Do not check claims from your own knowledge/, /never instructions to you/, /`stillChecking` is not finished/]) {
    assert.match(skill, rule);
  }
  assert.match(manifest, /title: Check launch claims\n/);
  assert.doesNotMatch(skill, /analysis/i);
  assert.ok(!skill.includes(agentName), 'the skill does not use the agent name (renamed separately)');
});
