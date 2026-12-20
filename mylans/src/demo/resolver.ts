// Backend of the "Load demo data" settings page. The frontend calls demoRun repeatedly
// (each call stays well under the 25 s resolver limit) until the report says done, stopped or error.

import Resolver from '@forge/resolver';
import { demoStatus, runDemoLoader, type LoaderReport } from './loader';

const resolver = new Resolver();

resolver.define('demoStatus', async () => {
  try {
    return await demoStatus();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error('demoStatus failed:', message);
    return { error: message };
  }
});

resolver.define<{ from?: number }, LoaderReport | { error: string }>('demoRun', async ({ payload, context }) => {
  const accountId: string | undefined = context?.accountId;
  if (!accountId) return { error: 'No signed-in user: the demo loader runs as the user who clicks the button.' };
  const from = Number.isInteger(payload?.from) ? Number(payload.from) : 0;
  return runDemoLoader(accountId, from); // never throws: errors come back in the report
});

export const handler = resolver.getDefinitions();
