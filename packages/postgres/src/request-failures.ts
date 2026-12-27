// Limits the refused requests of senders that have no session, such as a site
// that sends with its own token. The counts live beside the sign-in counts, so
// they outlast a restart and leave with them after a day (sign-in-records.mts).
//
// Two things are counted. The first is one secret sent for one name: once it
// has failed often enough it is not checked again until its time is over. The
// second is the client address. Behind a tunnel every client has the same one,
// so a full address count never decides about a secret: the caller still checks
// it, and only a refused request learns that it has to wait.

import { createHash } from 'node:crypto';
import { isValidIP, normalizeIP } from '@better-auth/core/utils/ip';
import { IdentityRefused, openIdentityDatabase, validateIdentityOptions, type IdentityOptions } from './identity-engine.mjs';

/** Refusals inside one window before a sender has to wait for its end. */
export const FAILURE_LIMITS = Object.freeze({ windowSeconds: 900, perSecret: 10, perAddress: 60 });

export interface RequestFailureOptions extends IdentityOptions {
  /** What is counted together, such as one kind of sender. */
  readonly scope: string;
  /** From the trusted gateway, never from a header the client chose. */
  readonly peerAddress: string;
}
export interface RequestFailures {
  /** Seconds until this secret is checked again; null when it may be checked now. */
  blocked(secret: string): Promise<number | null>;
  /** Count one refused request, with what it sent when that was complete.
   * Seconds to wait when a limit was already reached, otherwise null. */
  refused(secret: string | null): Promise<number | null>;
  close(): Promise<void>;
}

/** One request's counter. Nothing connects before the first question. */
export function openRequestFailures(options: RequestFailureOptions): RequestFailures {
  validateIdentityOptions(options);
  if (!/^[a-z][a-z-]{0,31}$/u.test(options.scope) || !isValidIP(options.peerAddress)) {
    throw new IdentityRefused('Counting refused requests needs a scope and a trusted address');
  }
  const { scope } = options;
  const address = `${scope}|address|${normalizeIP(options.peerAddress)}`;
  // The secret itself is never stored, nor a digest another table also holds.
  const named = (secret: string) => `${scope}|secret|${createHash('sha256').update(`${scope}\n${secret}`).digest('hex')}`;
  const limits: Record<string, number> = { [address]: FAILURE_LIMITS.perAddress };
  let resources: ReturnType<typeof openIdentityDatabase> | undefined;
  const pool = async () => (await (resources ??= openIdentityDatabase(options))).pool;

  /** The longest wait among these counts; null while every one is below its limit. */
  async function wait(keys: readonly string[]): Promise<number | null> {
    const { rows } = await (await pool()).query<{ key: string; count: number; seconds: number }>(
      `SELECT key, count, ceil((last_request + $2::bigint - extract(epoch FROM clock_timestamp()) * 1000) / 1000)::int AS seconds
         FROM noticeos_identity.auth_rate_limit WHERE key = ANY($1::text[])`,
      [keys, FAILURE_LIMITS.windowSeconds * 1000]);
    const waits = rows.filter(row => row.seconds > 0 && row.count >= (limits[row.key] ?? FAILURE_LIMITS.perSecret)).map(row => row.seconds);
    return waits.length === 0 ? null : Math.max(...waits);
  }
  return Object.freeze({
    blocked: (secret: string) => wait([named(secret)]),
    async refused(secret: string | null) {
      const keys = secret === null ? [address] : [address, named(secret)];
      // A full count is only read. A flood of made-up secrets adds no more rows
      // once its address is full, and cannot move the end of the window.
      const full = await wait(keys);
      if (full !== null) return full;
      // `last_request` is the first refusal of the window. The address comes
      // first in every statement, so two of them never wait for each other.
      await (await pool()).query(
        `INSERT INTO noticeos_identity.auth_rate_limit AS held (key, count, last_request)
         SELECT failed.key, 1, (extract(epoch FROM clock_timestamp()) * 1000)::bigint
           FROM unnest($1::text[]) WITH ORDINALITY AS failed(key, place) ORDER BY failed.place
         ON CONFLICT (key) DO UPDATE SET
           count = CASE WHEN held.last_request > EXCLUDED.last_request - $2::bigint THEN held.count + 1 ELSE 1 END,
           last_request = CASE WHEN held.last_request > EXCLUDED.last_request - $2::bigint THEN held.last_request ELSE EXCLUDED.last_request END`,
        [keys, FAILURE_LIMITS.windowSeconds * 1000]);
      return null;
    },
    async close() {
      const opened = await resources?.catch(() => undefined);
      await opened?.pool.end();
    },
  });
}
