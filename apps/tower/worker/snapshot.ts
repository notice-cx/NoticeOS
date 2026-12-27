import type { WorkspaceStore } from '@noticeos/postgres';

/** Everything `work` reads, from the store as it was at one moment. A total
 * and the days missing from it then describe the same data, whatever a
 * collection saves between the two reads. */
export const inSnapshot = <T>(store: WorkspaceStore, work: (at: WorkspaceStore) => Promise<T>): Promise<T> =>
  store.read((tx) => work({ ...store, read: (one) => one(tx) }), { snapshot: true });
