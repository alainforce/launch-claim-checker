// The worker retries LLM calls when isRetryableLlmError() says so, and that reads `status` from the error.
// This proves the field is really there: @forge/llm's own response check turns an HTTP error response,
// including the HTML 502 page seen on 2026-11-18, into a ForgeLlmAPIError carrying that status.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRequestLimitError, isRetryableLlmError, isUsageQuotaError, llmFailure, llmRetryDelays, TOKEN_LIMIT_RETRY_DELAYS_MS } from '@lans/check';
// Internal module of @forge/llm (not re-exported from its index): the code that throws on a non-OK response.
import { checkResponseError } from '@forge/llm/out/utils/error-handling';

const failWith = async (status: number, body: string, contentType: string) => {
  try {
    await checkResponseError(new Response(body, { status, headers: { 'content-type': contentType } }));
  } catch (e) {
    return e;
  }
  return assert.fail(`no error thrown for HTTP ${status}`);
};

test('@forge/llm errors carry the HTTP status, so 5xx gateway errors (HTML bodies too) are retried', async () => {
  const html502 = await failWith(502, '<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center></body></html>', 'text/html');
  assert.equal((html502 as { name?: string }).name, 'ForgeLlmAPIError');
  assert.equal((html502 as { status?: number }).status, 502);
  assert.equal(isRetryableLlmError(html502), true);

  for (const status of [429, 500, 503, 504, 529]) assert.equal(isRetryableLlmError(await failWith(status, '{"code":"X","message":"busy"}', 'application/json')), true, String(status));
  for (const status of [400, 401, 403]) assert.equal(isRetryableLlmError(await failWith(status, '{"code":"X","message":"no"}', 'application/json')), false, String(status));
});

test('@forge/llm errors carry the body code, so the hourly quota and the per-minute limits are told apart', async () => {
  const quota = await failWith(429, '{"code":"FORGE_LLMS_USAGE_QUOTA_EXCEEDED","message":"Usage quota exceeded"}', 'application/json');
  assert.equal((quota as { code?: string }).code, 'FORGE_LLMS_USAGE_QUOTA_EXCEEDED');
  assert.equal(isUsageQuotaError(quota), true);
  assert.equal(isRetryableLlmError(quota), false, 'the quota is not retried');
  assert.deepEqual(llmFailure(quota, Date.parse('2026-12-20T12:14:54Z'))?.code, 'llm-quota');

  const requests = await failWith(429, '{"code":"RATE_LIMIT_EXCEEDED","message":"Too many requests"}', 'application/json');
  assert.equal(isRequestLimitError(requests), true);
  assert.equal(isRetryableLlmError(requests), true);
  assert.deepEqual(llmRetryDelays(requests), TOKEN_LIMIT_RETRY_DELAYS_MS);

  const tokens = await failWith(429, '{"code":"FORGE_LLMS_TOKEN_LIMIT_EXCEEDED","message":"Forge LLM token usage limit exceeded."}', 'application/json');
  assert.equal(isUsageQuotaError(tokens), false);
  assert.deepEqual(llmRetryDelays(tokens), TOKEN_LIMIT_RETRY_DELAYS_MS);
});
