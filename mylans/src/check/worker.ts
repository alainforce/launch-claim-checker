// The check queue's consumer (manifest: check/worker.handler). The logic is in checkWorker.ts; this file
// only wires in Forge storage, the queue and @forge/llm.

import { createForgeLlm } from '@lans/forge';
import { createWorker } from './checkWorker';
import { getClaims, getRun, getSlot, getSnapshot, putClaims, putRun, putSlot } from './store';
import { pushEvents } from './queue';

export const handler = createWorker({
  getRun,
  putRun,
  getClaims,
  putClaims,
  getSlot,
  putSlot,
  getSnapshot,
  pushEvents,
  llm: (model) => createForgeLlm({ model }),
  now: () => Date.now(),
  log: console,
});
