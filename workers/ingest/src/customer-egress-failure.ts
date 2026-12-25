/** The marks a customer server's outbound proxy puts on a request it could not
 * finish. Miniflare turns an error thrown in the proxy into HTTP 500 with the
 * stack as its body, which a collector would read as the provider's own
 * answer, so the proxy answers with these marks instead. */
export const EGRESS_FAILURE_HEADER = 'x-noticeos-egress-failure';
export const EGRESS_CAUSE_HEADER = 'x-noticeos-egress-cause';
/** The length a streamed download declared. It replaces `content-length`: with
 * that header a download that breaks off leaves the Worker waiting for the rest. */
export const EGRESS_LENGTH_HEADER = 'x-noticeos-egress-length';
/** Names one request to the proxy, which removes it before the provider. */
export const EGRESS_REQUEST_HEADER = 'x-noticeos-egress-request';
/** Where a Worker tells the proxy that it stopped waiting for a request. Only
 * the proxy answers it; `.invalid` never resolves. */
export const EGRESS_STOP_URL = 'https://egress.invalid/stop';

/** The proxy's answer, or the error its fetch would have thrown: a TimeoutError
 * or a TypeError whose message is the cause. Only a mark carrying this server's
 * proof counts, so a provider's own headers cannot pass for one. */
export function raiseEgressFailure(response: Response, proof: string | undefined): Response {
  if (!proof) return response;
  const [mark, kind] = (response.headers.get(EGRESS_FAILURE_HEADER) ?? '').split(' ');
  if (mark !== proof) return response;
  const cause = response.headers.get(EGRESS_CAUSE_HEADER) ?? 'Network error';
  throw kind === 'timeout' ? new DOMException(cause, 'TimeoutError') : new TypeError(cause);
}

/** The fetch a customer server's jobs send with: it raises the proxy's marks,
 * and ends the proxy's request when the caller's own signal ends this one.
 * Miniflare does not pass an aborted fetch on, so the proxy would otherwise wait
 * for the provider long after the job recorded its timeout. */
export function customerFetch(proof: string | undefined, waitUntil: (work: Promise<unknown>) => void): typeof fetch {
  return async (input, init) => {
    if (!proof) return fetch(input, init);
    const sent = input instanceof Request ? input : undefined, signal = init?.signal ?? sent?.signal;
    const name = `${proof} ${crypto.randomUUID()}`, headers = new Headers(init?.headers ?? sent?.headers);
    headers.set(EGRESS_REQUEST_HEADER, name);
    try { return raiseEgressFailure(await fetch(input, { ...init, headers }), proof); }
    catch (error) {
      if (signal?.aborted) {
        const { name: reason } = (signal.reason ?? {}) as { name?: string };
        waitUntil(fetch(EGRESS_STOP_URL, { method: 'POST', headers: { [EGRESS_REQUEST_HEADER]: name },
          body: reason === 'TimeoutError' ? 'timeout' : 'stopped' }).then(answer => answer.body?.cancel(), () => undefined));
      }
      throw error;
    }
  };
}
