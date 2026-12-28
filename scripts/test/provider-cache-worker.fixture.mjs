import { openWorkspaceStore } from '../../packages/postgres/src/store.mjs';
import { cachedProviderRead, providerCacheScope } from '../../workers/ingest/src/provider-read-cache.ts';

/** One reading through the app's own cache code, with its lease in the
 * throwaway database. The outside service answers with the text it is sent. */
export default {
  async fetch(request, env, ctx) {
    const { workspaceId, namespace, text, version } = await request.json();
    const store = openWorkspaceStore(env.FIXTURE_CONNECTION, { workspaceId, maxConnections: 1 });
    let asked = false;
    try {
      const { value } = await cachedProviderRead({ store, cache: caches.default, scope: await providerCacheScope('one connection'), version }, {
        cacheNamespace: namespace, leaseNamespace: namespace.startsWith('ga4') ? 'ga4-read' : 'calendar-read', capability: 'fixture',
        nowMs: Date.now(), ttlMs: 3_600_000, leaseMs: 30_000, allowEarlyRead: true, failureRetryMs: 60_000,
      }, async () => {
        asked = true;
        return (await fetch('https://provider.example/', { method: 'POST', body: text })).text();
      }, error => { throw error; });
      return Response.json({ value, asked });
    } finally { ctx.waitUntil(store.close()); }
  },
};
