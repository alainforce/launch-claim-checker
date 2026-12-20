// The check queue. Events carry ids only; workers read everything else from storage.
// All LLM work shares one concurrency key, so at most 4 model calls run at a time per site
// (well under the Forge LLM limit of 100 requests per minute).

import { Queue } from '@forge/events';
import type { WorkerEvent } from '@lans/check';

export const CHECK_QUEUE = 'lansCheck';
const LLM_CONCURRENCY = { key: 'lans-llm', limit: 4 };

const queue = new Queue<WorkerEvent & Record<string, unknown>>({ key: CHECK_QUEUE });

export async function pushEvents(events: WorkerEvent[]): Promise<void> {
  for (let i = 0; i < events.length; i += 50) {
    await queue.push(events.slice(i, i + 50).map((body) => ({ body: body as WorkerEvent & Record<string, unknown>, concurrency: LLM_CONCURRENCY })));
  }
}
