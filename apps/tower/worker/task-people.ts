// The names of the people a hosted task answer mentions.
//
// Ntasks records a person who acted in Notice by the workspace's key and their
// account, so the record stays right when they change their name. Its pages show
// a name for each sender that the answer's `actors` list names.

import type { WorkspaceActor } from '@noticeos/postgres/identity';

const SENDER = /^service:.+\/tower:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/u;
const FORMER = 'Former member';
/** A member who set no name. The Members page shows their email address, which a task never does. */
const UNNAMED = 'Workspace member';

/** Every sender in the answer that is a person's account, with that account. */
function sendersIn(value: unknown, found = new Map<string, string>()): Map<string, string> {
  if (typeof value === 'string') {
    const account = SENDER.exec(value)?.[1];
    if (account) found.set(value, account);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) sendersIn(item, found);
  }
  return found;
}

export const shownName = (member: WorkspaceActor | undefined): string => {
  if (!member) return FORMER;
  const name = member.displayName.trim();
  return name === '' || /\S@\S/u.test(name) ? UNNAMED : name;
};

/** The answer with a name for each person it records, and for nobody else.
 * `members` reads the workspace the request was admitted to. The answer stays
 * as it was when that read fails: a change may already be saved. */
export async function withTaskPeople(reply: Response, members: () => Promise<readonly WorkspaceActor[]>): Promise<Response> {
  if (!reply.ok || !reply.headers.get('content-type')?.startsWith('application/json')) return reply;
  const text = await reply.text();
  const { status } = reply, headers = new Headers(reply.headers);
  headers.delete('content-length');
  const answer = (body: string) => new Response(body, { status, headers });
  if (!text.includes('/tower:')) return answer(text);
  try {
    const body: unknown = JSON.parse(text);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return answer(text);
    const senders = sendersIn(body);
    if (senders.size === 0) return answer(text);
    const byAccount = new Map((await members()).map(member => [member.principalId, member]));
    const named = 'actors' in body && Array.isArray(body.actors) ? body.actors as unknown[] : [];
    return answer(JSON.stringify({ ...body, actors: [...named,
      ...[...senders].map(([principalId, account]) => ({ principalId, displayName: shownName(byAccount.get(account)) }))] }));
  } catch { return answer(text); }
}
