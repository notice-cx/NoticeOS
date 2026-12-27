/** A workspace's collection switches, as the Tower and its server exchange them. */
export const COLLECTION_SOURCES_PATH = '/api/collection-sources';

export interface CollectionSource {
  readonly id: string;
  readonly label: string;
  /** The scheduled jobs that read it. */
  readonly jobs: readonly string[];
  /** The owner's choice. */
  readonly on: boolean;
  /** Whether this server's settings let this workspace collect from it.
   * A choice never widens this. Null when the server did not say. */
  readonly allowed: boolean | null;
}
export interface CollectionSources {
  /** The version of the saved choices, or 0 before the first one. */
  readonly version: number;
  readonly sources: readonly CollectionSource[];
}
export interface CollectionSourceChange {
  readonly source: string;
  readonly on: boolean;
  /** The version the person was looking at. */
  readonly expect: number;
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const version = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function readCollectionSourceChange(value: unknown): CollectionSourceChange | null {
  if (!record(value) || Object.keys(value).length !== 3) return null;
  const { source, on, expect } = value;
  return typeof source === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(source) && typeof on === 'boolean' && version(expect)
    ? { source, on, expect } : null;
}

/** The server's answer, or null when it has another shape. */
export function readCollectionSources(value: unknown): CollectionSources | null {
  if (!record(value) || !version(value.version) || !Array.isArray(value.sources)) return null;
  const sources: CollectionSource[] = [];
  for (const item of value.sources as unknown[]) {
    if (!record(item) || typeof item.id !== 'string' || typeof item.label !== 'string' || typeof item.on !== 'boolean'
      || (item.allowed !== null && typeof item.allowed !== 'boolean')
      || !Array.isArray(item.jobs) || item.jobs.some(job => typeof job !== 'string')) return null;
    sources.push({ id: item.id, label: item.label, jobs: item.jobs as string[], on: item.on, allowed: item.allowed });
  }
  return { version: value.version, sources };
}
