import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtures, textToAdf, textToStorage } from '@lans/demo';
import { buildExtractMessages, buildJudgeMessages, gatherEvidence } from '@lans/engine';
import { adfToText, storageToText, decodeEntities } from './text';
import { pageIdFromRemoteLink } from './links';
import { mapInOrder, MAX_RATE_LIMIT_WAIT_MS, RATE_LIMIT_RETRY_DELAYS_MS, readPage, readRelease, ReleaseTooLargeError, releaseJql, withRateLimitRetry, type ReadTimings, type Requester } from './reader';

test('round trip: every fixture description survives text -> ADF -> text', () => {
  for (const i of fixtures.release.issues) {
    const d = i.fields.description;
    if (d) assert.equal(adfToText(textToAdf(d)), d, i.key);
  }
});

test('round trip: every fixture page and the draft survive text -> storage -> text', () => {
  for (const p of fixtures.pages.pages) assert.equal(storageToText(textToStorage(p.body)), p.body, p.id);
  assert.equal(storageToText(textToStorage(fixtures.draft.body)), fixtures.draft.body.trim());
});

test('storage: attributes Confluence adds, entities, inline markup, lists, Jira macros', () => {
  const storage =
    '<h2 local-id="a1">Status</h2><p local-id="b2">It&rsquo;s <strong>done</strong> &amp; shipped&nbsp;now.</p>' +
    '<ul><li><p>First</p></li><li><p>Second</p></li></ul>' +
    '<p>See <ac:structured-macro ac:name="jira" ac:schema-version="1"><ac:parameter ac:name="server">System Jira</ac:parameter><ac:parameter ac:name="key">WL-19</ac:parameter></ac:structured-macro> and <ac:link><ri:page ri:content-title="DEC-012" /></ac:link>.</p>';
  assert.equal(storageToText(storage), '## Status\n\nIt’s done & shipped now.\n\n- First\n\n- Second\n\nSee WL-19 and DEC-012.');
});

test('entities: named and numeric', () => {
  assert.equal(decodeEntities('&lt;a&gt; &#39;x&#39; &#x2019; &unknown;'), "<a> 'x' ’ &unknown;");
});

test('ADF: headings, lists, hard breaks; a mention becomes @user (no name, no account id)', () => {
  const doc = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Scope' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Line one' }, { type: 'hardBreak' }, { type: 'mention', attrs: { id: 'acc-77', text: '@Priya' } }] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item' }] }] }] },
    ],
  };
  assert.equal(adfToText(doc), '## Scope\n\nLine one\n@user\n\n- item');
  assert.equal(adfToText(null), '');
});

test('remote links: all three page id styles', () => {
  const app = { type: 'com.atlassian.confluence', name: 'Confluence' };
  // Ours (demo loader): ?pageId=
  assert.equal(pageIdFromRemoteLink({ application: app, object: { url: 'https://s.atlassian.net/wiki/pages/viewpage.action?pageId=425987' } }), '425987');
  // Browser URL: /pages/<id>/<title>
  assert.equal(pageIdFromRemoteLink({ object: { url: 'https://s.atlassian.net/wiki/spaces/SHIFT/pages/98765/DEC-012+Move' } }), '98765');
  // Jira-created: globalId appId=...&pageId=..., URL without the id
  assert.equal(
    pageIdFromRemoteLink({ globalId: 'appId=3a1f-77&pageId=55501', application: app, object: { url: 'https://s.atlassian.net/wiki/x/AbCd' } }),
    '55501',
  );
});

test('remote links: non-Confluence links and other sites are ignored', () => {
  assert.equal(pageIdFromRemoteLink({ object: { url: 'https://github.com/org/repo/pull/12' } }), null);
  assert.equal(pageIdFromRemoteLink({ object: { url: 'https://other.atlassian.net/wiki/pages/viewpage.action?pageId=1' } }, 'https://s.atlassian.net/wiki'), null);
  assert.equal(pageIdFromRemoteLink({ object: { url: 'not a url' } }), null);
});

test('release JQL includes issues that were in the release', () => {
  assert.equal(releaseJql('WL', '3.0'), 'project = "WL" AND (fixVersion = "3.0" OR fixVersion WAS "3.0") ORDER BY key ASC');
  assert.equal(releaseJql('WL', 'v"2'), 'project = "WL" AND (fixVersion = "v\\"2" OR fixVersion WAS "v\\"2") ORDER BY key ASC');
});

test('reader maps REST JSON to engine inputs and skips unreadable pages', async () => {
  const responses: Record<string, unknown> = {
    '/rest/api/3/project/WL': { key: 'WL', name: 'Wardloom' },
    '/rest/api/3/project/WL/versions': [{ id: '1', name: '3.0', releaseDate: '2026-12-02', released: false, description: 'Big one' }],
    '/rest/api/3/issue/WL-1/remotelink': [
      { globalId: 'lans-demo:confluence-page:700', application: { type: 'com.atlassian.confluence' }, object: { url: 'https://s/wiki/pages/viewpage.action?pageId=700', title: 'DEC' } },
      { object: { url: 'https://s/wiki/pages/viewpage.action?pageId=701', title: 'Secret' } },
    ],
    '/wiki/api/v2/pages/700?body-format=storage': { id: '700', title: 'DEC', spaceId: '9', body: { storage: { value: '<p>Decided.</p>' } } },
    '/wiki/api/v2/spaces/9': { key: 'SHIFT' },
  };
  const req: Requester = async (_product, path) => {
    if (path.startsWith('/rest/api/3/search/jql')) {
      return {
        status: 200,
        json: {
          issues: [{
            key: 'WL-1',
            fields: {
              summary: 'S', description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'D' }] }] },
              issuetype: { name: 'Story' }, status: { name: 'Done', statusCategory: { key: 'done' } }, resolution: { name: 'Done' }, fixVersions: [{ name: '3.0' }],
            },
            changelog: { histories: [], total: 0 },
          }],
        },
      };
    }
    if (path in responses) return { status: 200, json: responses[path] };
    return { status: 404, json: { message: 'not found' } };
  };
  const read = await readRelease(req, 'WL', '3.0');
  assert.deepEqual(read.release.issues[0], {
    key: 'WL-1',
    fields: { summary: 'S', description: 'D', issuetype: { name: 'Story' }, status: { name: 'Done', statusCategory: { key: 'done' } }, resolution: { name: 'Done' }, fixVersions: [{ name: '3.0' }] },
    remoteLinks: [{ pageId: '700', title: 'DEC' }, { pageId: '701', title: 'Secret' }],
  });
  assert.deepEqual(read.pages, [{ id: '700', title: 'DEC', spaceKey: 'SHIFT', body: 'Decided.' }]);
  assert.deepEqual(read.notes, ['Page 701 ("Secret") could not be read (HTTP 404).']);
  assert.deepEqual(read.release.versions, [{ id: '1', name: '3.0', released: false, description: 'Big one', releaseDate: '2026-12-02' }]);
});

test('mapInOrder keeps input order with limited parallelism', async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await mapInOrder([30, 5, 20, 1, 10], 2, async (ms) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, ms));
    inFlight--;
    return ms * 2;
  });
  assert.deepEqual(out, [60, 10, 40, 2, 20]);
  assert.equal(peak, 2);
});

test('readPage returns the current version and the converted text', async () => {
  const req: Requester = async (_p, path) =>
    path === '/wiki/api/v2/pages/42?body-format=storage'
      ? { status: 200, json: { id: '42', title: 'Draft', version: { number: 7 }, body: { storage: { value: '<h1>T</h1><p>One. Two.</p>' } } } }
      : { status: 404, json: {} };
  assert.deepEqual(await readPage(req, '42'), { id: '42', title: 'Draft', version: 7, text: '# T\n\nOne. Two.' });
  await assert.rejects(readPage(req, '43'), /HTTP 404/);
});

test('change history is minimised: fix-version items only, no author at all', async () => {
  const { minimalHistories } = await import('./reader');
  const raw = [
    {
      created: '2026-11-18T07:33:13.307-0500',
      author: { displayName: 'Ada', accountId: 'acc-1', emailAddress: 'ada@example.com', avatarUrls: { '48x48': 'x' }, timeZone: 'UTC' },
      items: [
        { field: 'RemoteWorkItemLink', fromString: 'a', toString: 'b' },
        { field: 'Fix Version', fieldId: 'fixVersions', fromString: '3.0', toString: null, from: '1', to: null },
      ],
    },
    { created: '2026-11-18T08:00:00.000-0500', author: { displayName: 'Ada', emailAddress: 'ada@example.com' }, items: [{ field: 'status', fromString: 'To Do', toString: 'Done' }] },
  ] as never;
  const out = minimalHistories(raw);
  assert.deepEqual(out, [{ created: '2026-11-18T07:33:13.307-0500', items: [{ field: 'Fix Version', fieldId: 'fixVersions', fromString: '3.0', toString: null }] }]);
  assert.doesNotMatch(JSON.stringify(out), /Ada|example\.com|acc-1|avatar|timeZone|author/);
});

test('storage: a user mention becomes @user, with or without a link body', () => {
  const storage =
    '<p>Owner: <ac:link><ri:user ri:account-id="acc-9" ri:userkey="k" /></ac:link>, reviewed by ' +
    '<ac:link><ri:user ri:account-id="acc-8" /><ac:plain-text-link-body><![CDATA[Grace Hopper]]></ac:plain-text-link-body></ac:link>.</p>';
  assert.equal(storageToText(storage), 'Owner: @user, reviewed by @user.');
});

// Privacy item C (step 4): no person field may reach a stored snapshot or a prompt. The fake site returns
// every person field the real APIs can carry (assignee, reporter, creator, change authors, page authors and
// owners, version drivers, mentions); none of the sentinel values may survive the reader, the evidence or
// the judge prompts.
test('no person field reaches the snapshot or a prompt', async () => {
  const SENTINELS = ['Ada Lovelace', 'acc-ada', 'ada@example.com', 'Bob Reporter', 'acc-bob', 'Cy Creator', 'acc-cy', 'Dee Author', 'acc-dee', 'Eve Owner', 'acc-eve', 'Finn Driver', 'acc-finn', 'Gil Mention', 'acc-gil', 'Hal Pagementioned', 'acc-hal', 'avatar.example'];
  const person = (name: string, id: string) => ({ displayName: name, accountId: id, emailAddress: `${id.slice(4)}@example.com`, avatarUrls: { '48x48': 'https://avatar.example/x.png' }, timeZone: 'UTC', active: true });
  const adf = {
    type: 'doc', version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Done, thanks ' }, { type: 'mention', attrs: { id: 'acc-gil', text: '@Gil Mention' } }] }],
  };
  const issue = {
    key: 'WL-1',
    fields: {
      summary: 'Two-way sync', description: adf, issuetype: { name: 'Story' },
      status: { name: 'Done', statusCategory: { key: 'done' } }, resolution: { name: 'Done' }, fixVersions: [{ name: '3.1' }],
      // Not requested by the reader, but a real API might still send them:
      assignee: person('Ada Lovelace', 'acc-ada'), reporter: person('Bob Reporter', 'acc-bob'), creator: person('Cy Creator', 'acc-cy'),
    },
    changelog: {
      total: 1,
      histories: [{ created: '2026-11-18T07:33:13.307-0500', author: person('Dee Author', 'acc-dee'), items: [{ field: 'Fix Version', fieldId: 'fixVersions', fromString: '3.0', toString: '3.1' }] }],
    },
  };
  const pageJson = (id: string, title: string, storage: string) => ({
    id, title, spaceId: '9', authorId: 'acc-eve', ownerId: 'acc-eve', lastOwnerId: 'acc-eve',
    version: { number: 3, authorId: 'acc-eve', createdAt: '2026-11-18T00:00:00Z' },
    body: { storage: { value: storage } },
  });
  const responses: Record<string, unknown> = {
    '/rest/api/3/project/WL': { key: 'WL', name: 'Wardloom', lead: person('Eve Owner', 'acc-eve') },
    '/rest/api/3/project/WL/versions': [{ id: '1', name: '3.0', releaseDate: '2026-12-02', released: false, driver: 'acc-finn', driverUser: person('Finn Driver', 'acc-finn') }],
    '/rest/api/3/issue/WL-1/remotelink': [{ application: { type: 'com.atlassian.confluence' }, object: { url: 'https://s/wiki/pages/viewpage.action?pageId=700', title: 'DEC' } }],
    '/wiki/api/v2/pages/700?body-format=storage': pageJson('700', 'DEC', '<p>Moved to 3.1, decided with <ac:link><ri:user ri:account-id="acc-hal" /></ac:link>.</p>'),
    '/wiki/api/v2/pages/42?body-format=storage': pageJson('42', 'Draft', '<p>Two-way sync ships in 3.0. Ask <ac:link><ri:user ri:account-id="acc-hal" /><ac:link-body>Hal Pagementioned</ac:link-body></ac:link>.</p>'),
    '/wiki/api/v2/spaces/9': { key: 'SHIFT', authorId: 'acc-eve' },
  };
  const req: Requester = async (_p, path) => {
    if (path.startsWith('/rest/api/3/search/jql')) return { status: 200, json: { issues: [issue] } };
    return path in responses ? { status: 200, json: responses[path] } : { status: 404, json: {} };
  };

  const read = await readRelease(req, 'WL', '3.0');
  const page = await readPage(req, '42');
  // Exactly what the start resolver stores (mylans/src/check/resolvers.ts: putSnapshot).
  const snapshot = JSON.stringify({ pageText: page.text, release: read.release, pages: read.pages });
  const set = gatherEvidence(read.release, read.pages);
  const claim = { id: 'c1', text: 'Two-way sync ships in 3.0.', quote: 'Two-way sync ships in 3.0.', start: 0, type: 'fact' as const };
  const prompts = JSON.stringify([
    buildExtractMessages(page.text, { title: page.title }),
    buildJudgeMessages('judge', claim, set, set.items.map((i) => i.id)),
    buildJudgeMessages('verify', claim, set, set.items.map((i) => i.id)),
  ]);

  // The fixture really did carry the data through the reader (so the test can fail).
  assert.match(snapshot, /removed from|3\.1/);
  assert.match(prompts, /Change 2026-11-18: removed from 3\.0, moved to 3\.1\./);
  for (const s of SENTINELS) {
    assert.ok(!snapshot.includes(s), `snapshot contains "${s}"`);
    assert.ok(!prompts.includes(s), `a prompt contains "${s}"`);
  }
  assert.doesNotMatch(prompts, / by [A-Z]/, 'no "by <name>" in any evidence line');
});

// --- Big releases (Week 4 step 2) -----------------------------------------------------------------------

/** A fake site with `n` issues in the release, served 100 per search page; issue i links page 900+(i%k). */
function bigSite(n: number, linkedPages = 0) {
  const calls: string[] = [];
  const issue = (i: number) => ({
    key: `BIG-${i}`,
    fields: { summary: `S${i}`, issuetype: { name: 'Story' }, status: { name: 'Done', statusCategory: { key: 'done' } }, resolution: null, fixVersions: [{ name: '1.0' }] },
    changelog: { histories: [], total: 0 },
  });
  const req: Requester = async (_product, path) => {
    calls.push(path);
    if (path === '/rest/api/3/project/BIG') return { status: 200, json: { key: 'BIG', name: 'Big' } };
    if (path === '/rest/api/3/project/BIG/versions') return { status: 200, json: [{ id: '1', name: '1.0', released: false }] };
    if (path.startsWith('/rest/api/3/search/jql')) {
      const page = Number(/nextPageToken=p(\d+)/.exec(path)?.[1] ?? 0);
      const issues = Array.from({ length: Math.max(0, Math.min(100, n - page * 100)) }, (_, k) => issue(page * 100 + k + 1));
      return { status: 200, json: { issues, ...((page + 1) * 100 < n ? { nextPageToken: `p${page + 1}` } : {}) } };
    }
    const link = /^\/rest\/api\/3\/issue\/BIG-(\d+)\/remotelink$/.exec(path);
    if (link) {
      const id = linkedPages ? 900 + (Number(link[1]) % linkedPages) : 0;
      return { status: 200, json: linkedPages ? [{ object: { url: `https://s/wiki/pages/viewpage.action?pageId=${id}`, title: `P${id}` } }] : [] };
    }
    const page = /^\/wiki\/api\/v2\/pages\/(\d+)\?body-format=storage$/.exec(path);
    // Every third page is unreadable, to check that notes keep link order.
    if (page) return Number(page[1]) % 3 === 0 ? { status: 403, json: {} } : { status: 200, json: { id: page[1], title: `P${page[1]}`, spaceId: '9', body: { storage: { value: `<p>Body ${page[1]}</p>` } } } };
    if (path === '/wiki/api/v2/spaces/9') return { status: 200, json: { key: 'SP' } };
    return { status: 404, json: {} };
  };
  return { req, calls };
}

test('maxIssues: a release over the limit stops while paging the search, before any per-issue call', async () => {
  const { req, calls } = bigSite(375);
  await assert.rejects(readRelease(req, 'BIG', '1.0', { maxIssues: 150 }), (e: unknown) => {
    assert.ok(e instanceof ReleaseTooLargeError);
    assert.equal(e.limit, 150);
    assert.equal(e.atLeast, 200);
    return true;
  });
  assert.equal(calls.filter((c) => c.startsWith('/rest/api/3/search/jql')).length, 2);
  assert.equal(calls.filter((c) => c.includes('/remotelink')).length, 0);
});

test('maxIssues: a release at the limit is read in full', async () => {
  const { req } = bigSite(150);
  const read = await readRelease(req, 'BIG', '1.0', { maxIssues: 150 });
  assert.equal(read.release.issues.length, 150);
});

test('onTiming reports every phase with its calls, and the result is the same with or without it', async () => {
  const { req } = bigSite(230, 7);
  let t: ReadTimings | undefined;
  const timed = await readRelease(req, 'BIG', '1.0', { concurrency: 16, onTiming: (x) => (t = x) });
  const plain = await readRelease(bigSite(230, 7).req, 'BIG', '1.0');
  assert.deepEqual(timed, plain);
  assert.ok(t);
  assert.equal(t.searchCalls, 3);
  assert.equal(t.issues, 230);
  assert.equal(t.perIssueCalls, 230);
  assert.equal(t.pages, 7);
  for (const k of ['metaMs', 'searchMs', 'perIssueMs', 'pagesMs', 'totalMs'] as const) assert.ok(t[k] >= 0, k);
});

test('linked pages read in parallel keep link order, and unreadable pages become notes in that order', async () => {
  const { req, calls } = bigSite(20, 7);
  const read = await readRelease(req, 'BIG', '1.0', { concurrency: 16 });
  // Issue BIG-i links page 900 + (i % 7): first seen in the order 901, 902, ..., 906, 900.
  const order = ['901', '902', '903', '904', '905', '906', '900'];
  const readableIds = order.filter((id) => Number(id) % 3 !== 0);
  assert.deepEqual(read.pages.map((p) => p.id), readableIds);
  assert.ok(read.pages.every((p) => p.spaceKey === 'SP'));
  assert.deepEqual(read.pages.map((p) => p.id), ['901', '902', '904', '905']);
  assert.deepEqual(read.notes, ['903', '906', '900'].map((id) => `Page ${id} ("P${id}") could not be read (HTTP 403).`));
  assert.equal(calls.filter((c) => c === '/wiki/api/v2/spaces/9').length, 1, 'each space is read once');
});

// --- Rate limiting (Jira / Confluence 429) ------------------------------------------------------------

test('429 is retried after 1, 2, 4 s; Retry-After is honoured but capped at 4 s; then the 429 is returned', async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  // Two 429s, then success.
  let n = 0;
  const flaky: Requester = async () => (++n <= 2 ? { status: 429, json: {}, ...(n === 2 ? { retryAfterSeconds: 3 } : {}) } : { status: 200, json: { ok: true } });
  assert.deepEqual(await withRateLimitRetry(flaky, { sleep })('jira', '/x'), { status: 200, json: { ok: true } });
  assert.deepEqual(waits, [1000, 3000]); // second wait: Retry-After 3 s beats the scheduled 2 s
  // Always 429, with a huge Retry-After: three capped waits, then the 429 itself.
  waits.length = 0;
  let calls = 0;
  const always: Requester = async () => (calls++, { status: 429, json: { message: 'slow down' }, retryAfterSeconds: 120 });
  const res = await withRateLimitRetry(always, { sleep })('confluence', '/y');
  assert.equal(res.status, 429);
  assert.equal(calls, 4);
  assert.deepEqual(waits, [4000, 4000, 4000]);
  assert.equal(MAX_RATE_LIMIT_WAIT_MS, 4000);
  assert.deepEqual(RATE_LIMIT_RETRY_DELAYS_MS, [1000, 2000, 4000]);
});

test('other statuses pass through at once, without waiting', async () => {
  for (const status of [200, 400, 401, 403, 404, 500, 503]) {
    const waits: number[] = [];
    let calls = 0;
    const req: Requester = async () => (calls++, { status, json: {} });
    assert.equal((await withRateLimitRetry(req, { sleep: async (ms) => void waits.push(ms) })('jira', '/z')).status, status);
    assert.equal(calls, 1, String(status));
    assert.deepEqual(waits, []);
  }
});

test('a release read survives a burst of 429s on remote links', async () => {
  const { req } = bigSite(30, 2);
  const hits = new Map<string, number>();
  const bursty: Requester = async (product, path) => {
    if (path.endsWith('/remotelink') && (hits.get(path) ?? 0) < 1) {
      hits.set(path, 1);
      return { status: 429, json: {}, retryAfterSeconds: 1 };
    }
    return req(product, path);
  };
  const retried = await readRelease(withRateLimitRetry(bursty, { sleep: async () => {} }), 'BIG', '1.0', { concurrency: 16 });
  const plain = await readRelease(bigSite(30, 2).req, 'BIG', '1.0', { concurrency: 16 });
  assert.deepEqual(retried, plain);
});
