// The collector with the tracked panel asked live, for the tests whose invented provider answers a
// search in the call that asks for it. They check what holds for every report, and what going back
// to live searches needs. The weekly collection as it ships is in serp-panel-queue.test.ts.
import { runCustomerDataForSeo as customer } from '../src/customer-dataforseo.js';
import { runDataForSeoDumps as dumps, runDataForSeoRecovery as recovery } from '../src/dataforseo-dumps.js';

const LIVE = { serpPanelDelivery: 'live' } as const;
export const runDataForSeoDumps: typeof dumps = (env, options) => dumps(env, { ...LIVE, ...options });
export const runDataForSeoRecovery: typeof recovery = (env, options) => recovery(env, { ...LIVE, ...options });
export const runCustomerDataForSeo: typeof customer = (env, input, provider) => customer(env, input, { ...LIVE, ...provider });
