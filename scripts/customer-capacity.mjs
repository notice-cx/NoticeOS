import { openWorkspaceStore } from '../packages/postgres/src/store.mjs';
import { CUSTOMER_CAPACITY_URL } from './customer-collection.mjs';

/** The sizes a customer server's operator asks for: the database on disk, then
 * each scheduled workspace's own tables. The ingest Worker measures those under
 * the workspace's grant, and counts and byte totals are all that leave it. */
export async function readCustomerCapacity({ connectionString, workspaces, worker }) {
  let databaseBytes = null;
  const measured = [];
  for (const { workspaceId, serviceId } of workspaces) {
    const store = openWorkspaceStore(connectionString, { workspaceId, maxConnections: 1 });
    let address;
    try {
      [{ address, bytes: databaseBytes }] = await store.read(tx => tx.query(`SELECT slug AS address,
        pg_database_size(current_database())::float8 AS bytes FROM noticeos.workspaces WHERE workspace_id=$1::uuid`, [tx.workspaceId]));
    } finally { await store.close(); }
    const response = await worker.fetch(new Request(CUSTOMER_CAPACITY_URL, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceId, serviceId }),
      signal: AbortSignal.timeout(150_000),
    }));
    if (!response.ok) throw new Error('The workspace could not be measured.');
    measured.push({ address, inventory: await response.json() });
  }
  return { databaseBytes, workspaces: measured };
}
