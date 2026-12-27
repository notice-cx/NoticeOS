// Limits the refused requests of senders that have no session, such as a site
// that sends with its own token. The counts live beside the sign-in counts, so
// they outlast a restart and leave with them after a day (sign-in-records.mts).
//
// A count decides only what a refused request is told: that it was refused, or
// that it has to wait. The caller checks what was sent first, so neither one's
// own mistakes nor somebody else's stop a sender whose secret is right. That
// matters behind a tunnel, where every sender has the same address.

import { createHash } from 'node:crypto';
import { isValidIP, normalizeIP } from '@better-auth/core/utils/ip';
import { IdentityRefused, openIdentityDatabase, validateIdentityOptions, type IdentityOptions } from './identity-engine.mjs';

/** Refusals inside one window before a sender has to wait for its end. */
export const FAILURE_LIMITS = Object.freeze({ windowSeconds: 900, perSecret: 10, perAddress: 60 });

export interface RefusedRequest extends IdentityOptions {
  /** What is counted together, such as one kind of sender. */
  readonly scope: string;
  /** From the trusted gateway, never from a header the client chose. */
  readonly peerAddress: string;
  /** What was checked and found wrong. */
  readonly secret: string;
}

/** Count one refused request. Seconds to wait when a limit was already reached,
 * otherwise null. Its connection is closed when it answers. */
export async function countRefusedRequest(refused: RefusedRequest): Promise<number | null> {
  validateIdentityOptions(refused);
  if (!/^[a-z][a-z-]{0,31}$/u.test(refused.scope) || !isValidIP(refused.peerAddress)) {
    throw new IdentityRefused('Counting refused requests needs a scope and a trusted address');
  }
  const { scope } = refused;
  const address = `${scope}|address|${normalizeIP(refused.peerAddress)}`;
  // The secret itself is never stored, nor a digest another table also holds.
  const secret = `${scope}|secret|${createHash('sha256').update(`${scope}\n${refused.secret}`).digest('hex')}`;
  const window = FAILURE_LIMITS.windowSeconds * 1000;
  const { pool } = await openIdentityDatabase(refused);
  try {
    // A full count is only read. A flood of made-up secrets adds no more rows
    // once its address is full, and cannot move the end of the window.
    const { rows: [full] } = await pool.query<{ seconds: number | null }>(
      `SELECT max(ceil((last_request + $5::bigint - extract(epoch FROM clock_timestamp()) * 1000) / 1000))::int AS seconds
         FROM noticeos_identity.auth_rate_limit
        WHERE (key = $1 AND count >= $2::int OR key = $3 AND count >= $4::int)
          AND last_request > extract(epoch FROM clock_timestamp()) * 1000 - $5::bigint`,
      [address, FAILURE_LIMITS.perAddress, secret, FAILURE_LIMITS.perSecret, window]);
    if (full?.seconds) return full.seconds;
    // `last_request` is the first refusal of the window. The address comes
    // first in every statement, so two of them never wait for each other.
    await pool.query(
      `INSERT INTO noticeos_identity.auth_rate_limit AS held (key, count, last_request)
       SELECT failed.key, 1, (extract(epoch FROM clock_timestamp()) * 1000)::bigint
         FROM unnest($1::text[]) WITH ORDINALITY AS failed(key, place) ORDER BY failed.place
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN held.last_request > EXCLUDED.last_request - $2::bigint THEN held.count + 1 ELSE 1 END,
         last_request = CASE WHEN held.last_request > EXCLUDED.last_request - $2::bigint THEN held.last_request ELSE EXCLUDED.last_request END`,
      [[address, secret], window]);
    return null;
  } finally { await pool.end(); }
}
