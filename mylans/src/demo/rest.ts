// Thin REST helpers for the demo loader. Every call runs as the user who clicked (asUser()).
// Errors carry method, path, status and the start of the response body: never request headers.

import api, { type Route } from '@forge/api';

export class RestError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(`${method} ${path} -> HTTP ${status}: ${body.slice(0, 400)}`);
    this.name = 'RestError';
  }
}

type Product = 'jira' | 'confluence';
type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

const pathOf = (r: Route) => r.value;

async function call<T>(product: Product, method: Method, r: Route, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; json: T }> {
  const init = {
    method,
    headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  const res = product === 'jira' ? await api.asUser().requestJira(r, init) : await api.asUser().requestConfluence(r, init);
  const text = await res.text();
  if (!res.ok && !okStatuses.includes(res.status)) throw new RestError(method, pathOf(r), res.status, text);
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }
  return { status: res.status, json: json as T };
}

export const jira = {
  get: <T>(r: Route, okStatuses?: number[]) => call<T>('jira', 'GET', r, undefined, okStatuses),
  post: <T>(r: Route, body: unknown) => call<T>('jira', 'POST', r, body),
  put: <T>(r: Route, body: unknown) => call<T>('jira', 'PUT', r, body),
  del: <T>(r: Route) => call<T>('jira', 'DELETE', r),
};

export const confluence = {
  get: <T>(r: Route, okStatuses?: number[]) => call<T>('confluence', 'GET', r, undefined, okStatuses),
  post: <T>(r: Route, body: unknown) => call<T>('confluence', 'POST', r, body),
  put: <T>(r: Route, body: unknown) => call<T>('confluence', 'PUT', r, body),
};

/** Run `fn` over `items` with at most `limit` in flight; stops starting new items once `shouldStop()`. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>, shouldStop: () => boolean = () => false): Promise<{ results: R[]; complete: boolean }> {
  const results: R[] = [];
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (next < items.length) {
      if (shouldStop()) {
        stopped = true;
        return;
      }
      const item = items[next++];
      results.push(await fn(item));
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return { results, complete: !stopped };
}
