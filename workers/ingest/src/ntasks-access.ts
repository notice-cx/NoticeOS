// Who a saved key or a signed-in person is in Ntasks, shared between reads for
// a few seconds.
//
// Ntasks allows 30 requests a minute from one address to its access addresses.
// Everyone on a customer server shares one address, and every task request asks
// who the saved key is. Only that answer is shared. The projects the key
// reaches, which Ntasks does not count, are read again for every request, so a
// refused key or a changed grant shows at once. A write always asks again.

import { isolateState } from './isolate-state.js';

const SHARED_MS = 10_000;
/** How long a read waits for the answer another request asked for. */
const WAIT_MS = 3_000;
const POLL_MS = 25;

export type AccessReply = { readonly status: number; readonly body: unknown };
/** `reply` is null while the request that asked still waits for Ntasks. */
type Asked = { readonly at: number; reply: AccessReply | null };

const asked = new Map<string, Asked>();
isolateState('Ntasks access answers', { forget: () => asked.clear(), held: () => asked.size > 0 });

/** The answer to `ask` for `key`, which names the workspace, its connection and
 * the version of the saved key. Without `fresh` it is at most ten seconds old.
 * A request's own fetch cannot serve another request, so a read that comes
 * while one is on its way looks for the stored answer. Only a 200 is kept. */
export async function ntasksAccess(key: string, ask: () => Promise<AccessReply>,
  { fresh, now }: { fresh: boolean; now: () => number }): Promise<AccessReply> {
  for (let waited = 0; !fresh && waited < WAIT_MS; waited += POLL_MS) {
    const found = asked.get(key);
    if (!found || now() - found.at >= (found.reply ? SHARED_MS : WAIT_MS)) break;
    if (found.reply) return found.reply;
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
  const mine: Asked = { at: now(), reply: null }, before = asked.get(key);
  for (const [other, { at }] of asked) if (mine.at - at >= SHARED_MS) asked.delete(other);
  asked.set(key, mine);
  let status: number | undefined;
  try {
    const reply = await ask();
    status = reply.status;
    if (status === 200) mine.reply = reply;
    return reply;
  } finally {
    if (!mine.reply && asked.get(key) === mine) {
      // A refusal ends the earlier answer. Ntasks being busy or away says nothing about it.
      if (before?.reply && status !== 401 && status !== 403) asked.set(key, before);
      else asked.delete(key);
    }
  }
}
