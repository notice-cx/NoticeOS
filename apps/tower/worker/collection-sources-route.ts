/** Which sources a customer workspace's schedule collects from. Everyone in the
 * workspace reads the choices; its owner changes one at a time. The choices can
 * only narrow what the server's own settings allow, and the schedule reads them
 * again before every run (`customerSchedules`). */
import type { WorkspaceStore } from '@noticeos/postgres';
import { readCollectionSourceChange, type CollectionSources } from '@noticeos/contract/collection-sources';
import { readBoundedJsonText } from '../../../scripts/bounded-json-body.mjs';
import { COLLECTION_SOURCES_DOCUMENT, CUSTOMER_SOURCES, switchedOffSources } from '../../../scripts/customer-collection.mjs';
import { collectionSourcesRequest } from '../../../scripts/workspace-operations.mjs';
import { planInputs } from './hosted-workflow-read';
import { isJsonRequest, JSON_HEADERS, jsonError } from './http';
import { readWorkspaceDocument, saveWorkspaceDocument, type StoredDocument } from './workspace-document';

export interface CollectionSourceBindings {
  /** Set by the customer runtime from the host's settings: for each source,
   * every workspace or the ones it names. It holds no credential. */
  NOTICEOS_CUSTOMER_SOURCES?: string;
  NOTICEOS_CUSTOMER_SCHEDULES?: { fetch(request: Request): Promise<Response> };
}

function allowed(env: CollectionSourceBindings, workspaceId: string, source: string): boolean | null {
  if (env.NOTICEOS_CUSTOMER_SOURCES === undefined) return null;
  const limit = (JSON.parse(env.NOTICEOS_CUSTOMER_SOURCES) as Record<string, unknown>)[source];
  return limit === true || Array.isArray(limit) && limit.includes(workspaceId);
}

export async function handleCollectionSources(request: Request, env: CollectionSourceBindings, store: WorkspaceStore, principal: string): Promise<Response> {
  const workspaceId = await store.workspaceId();
  const answer = (saved: StoredDocument | null) => {
    const off = saved ? switchedOffSources(saved.body) : [];
    const body: CollectionSources = { version: saved?.version ?? 0, sources: CUSTOMER_SOURCES.map(source =>
      ({ ...source, on: !off.includes(source.id), allowed: allowed(env, workspaceId, source.id) })) };
    return Response.json(body, { headers: JSON_HEADERS });
  };
  if (request.method === 'GET') return answer(await store.read(tx => readWorkspaceDocument(tx, COLLECTION_SOURCES_DOCUMENT)));
  if (!isJsonRequest(request)) return jsonError('unsupported_media_type', 415);
  let input: unknown;
  try { input = JSON.parse(await readBoundedJsonText(request, 1024)); } catch { return jsonError('invalid_collection_source', 400); }
  const change = readCollectionSourceChange(input);
  if (!change || !CUSTOMER_SOURCES.some(source => source.id === change.source)) return jsonError('invalid_collection_source', 400);
  // Switching off is always possible. Switching on never goes past the server's settings.
  if (change.on && allowed(env, workspaceId, change.source) === false) return jsonError('source_not_allowed', 409);
  const saved = await store.write(async tx => {
    const before = await readWorkspaceDocument(tx, COLLECTION_SOURCES_DOCUMENT), off = before ? switchedOffSources(before.body) : [];
    // A repeated press, or one whose answer was lost, changes nothing more.
    if (off.includes(change.source) === !change.on) return before ?? { body: { off: [] }, version: 0 };
    const body = { off: change.on ? off.filter(id => id !== change.source) : [...off, change.source] };
    return (before?.version ?? 0) === change.expect && await saveWorkspaceDocument(tx, COLLECTION_SOURCES_DOCUMENT, body, change.expect, principal)
      ? { body, version: change.expect + 1 } : null;
  });
  if (!saved) return jsonError('collection_sources_changed', 409);
  // The running schedule plans again now instead of at its next hourly look. A
  // run asks for the choices itself, so a lost message collects nothing extra.
  try { await env.NOTICEOS_CUSTOMER_SCHEDULES?.fetch(new Request(`https://schedule.internal/${workspaceId}?inputs=${await planInputs(store)}`)); }
  catch { /* The choice is saved. */ }
  return answer(saved);
}

export { collectionSourcesRequest };
