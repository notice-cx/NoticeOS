import { COLLECTION_SOURCES_PATH, readCollectionSources, type CollectionSourceChange, type CollectionSources } from '@noticeos/contract/collection-sources';
import { ApiError, type ApiTransport } from './api';
import { responseJson } from './response-value';

async function request(fetch: ApiTransport, init: RequestInit): Promise<CollectionSources> {
  const response = await fetch(COLLECTION_SOURCES_PATH, init);
  const value = await responseJson(response, 'Collection sources');
  if (!response.ok) {
    const error = value && typeof value === 'object' && 'error' in value ? value.error : undefined;
    throw new ApiError(error === 'collection_sources_changed' ? 'Someone else changed these. This is the latest: choose again.'
      : error === 'source_not_allowed' ? 'This server doesn’t collect from this source for your workspace.'
      : response.status === 403 ? 'Only an owner of this workspace can change this.' : 'Not saved. Try again.', response.status);
  }
  const sources = readCollectionSources(value);
  if (!sources) throw new Error('Collection sources returned an invalid response.');
  return sources;
}
export const fetchCollectionSourcesRequest = (fetch: ApiTransport, signal?: AbortSignal) =>
  request(fetch, { signal, headers: { accept: 'application/json' } });
export const chooseCollectionSourceRequest = (fetch: ApiTransport, change: CollectionSourceChange) =>
  request(fetch, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(change) });
