// The token a site sends with. It names its workspace, and the second half of its
// secret part is a mark that only this installation can make. The mark lets the
// server tell a token it issued from a made-up one without the database, so that
// it can work on the first ahead of the second when many arrive. It lets nobody
// in: the stored digest of the whole token decides that, for every request.
//
// A token without the mark can still be right. It was issued before there was
// one, or under another identity secret, and only waits with the made-up ones.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const TOKEN = /^noticeos_site_v1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/u;
const RANDOM_BYTES = 16;

const mark = (secret: string, workspaceId: string, random: Uint8Array): Buffer =>
  createHmac('sha256', secret).update(`noticeos.site-token\n${workspaceId}\n`).update(random).digest().subarray(0, 16);

export function issueSiteToken(secret: string, workspaceId: string): string {
  if (secret.length < 32) throw new Error('A site token needs the identity secret');
  const random = randomBytes(RANDOM_BYTES);
  return `noticeos_site_v1.${workspaceId}.${Buffer.concat([random, mark(secret, workspaceId, random)]).toString('base64url')}`;
}

/** The workspace a token names, whoever made the token; null for anything else. */
export const siteTokenWorkspace = (token: string): string | null => TOKEN.exec(token)?.[1] ?? null;

/** The workspace of a token with this installation's mark; null for any other. */
export function markedTokenWorkspace(secret: string, token: string): string | null {
  const [, workspaceId, part] = TOKEN.exec(token) ?? [];
  if (!workspaceId || !part) return null;
  const bytes = Buffer.from(part, 'base64url');
  return timingSafeEqual(bytes.subarray(RANDOM_BYTES), mark(secret, workspaceId, bytes.subarray(0, RANDOM_BYTES))) ? workspaceId : null;
}
