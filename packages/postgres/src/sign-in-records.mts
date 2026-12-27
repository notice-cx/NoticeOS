/** Removes the sign-in records that nothing reads any more. A sign-in keeps a
 * network address and a browser name, and a request counter keeps an address. */
import { sql } from 'kysely';
import { openIdentityDatabase, IdentityRefused, type IdentityOptions } from './identity-engine.mjs';

/** Days a record stays after the sign-in or code ended, or after the last request was counted. */
export const SIGN_IN_RECORD_DAYS = Object.freeze({ signIns: 30, codes: 1, counters: 1 });
const BATCH = 1000;

export interface RemovedSignInRecords { readonly signIns: number; readonly codes: number; readonly counters: number }

/** An agent's permission outlives the sign-in that gave it: the store only clears its link. */
export async function removeOldSignInRecords(input: IdentityOptions): Promise<RemovedSignInRecords> {
  let resources: Awaited<ReturnType<typeof openIdentityDatabase>> | undefined;
  try {
    const connection = new URL(input.connectionString);
    // The limits also cover the role check, which runs before any transaction.
    connection.searchParams.set('options', '-c statement_timeout=5000 -c lock_timeout=1000');
    connection.searchParams.set('query_timeout', '6000');
    resources = await openIdentityDatabase({ ...input, connectionString: connection.href });
    const { database } = resources;
    // Small batches, and never a wait for a record that a sign-in is using at this moment.
    const remove = async (table: string, old: ReturnType<typeof sql>): Promise<number> => {
      const name = sql.table(`noticeos_identity.${table}`);
      for (let removed = 0; ;) {
        const result = await sql`DELETE FROM ${name} WHERE id IN (
          SELECT id FROM ${name} WHERE ${old} LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`.execute(database);
        const count = Number(result.numAffectedRows ?? 0);
        removed += count;
        if (count < BATCH) return removed;
      }
    };
    const ended = (days: number) => sql`expires_at < clock_timestamp() - make_interval(days => ${days})`;
    return Object.freeze({
      signIns: await remove('auth_session', ended(SIGN_IN_RECORD_DAYS.signIns)),
      codes: await remove('auth_verification', ended(SIGN_IN_RECORD_DAYS.codes)),
      counters: await remove('auth_rate_limit',
        sql`last_request < (extract(epoch FROM clock_timestamp()) - ${SIGN_IN_RECORD_DAYS.counters}::int * 86400) * 1000`),
    });
  } catch { throw new IdentityRefused('Old sign-in records were not removed'); }
  finally { await resources?.database.destroy().catch(() => undefined); }
}
