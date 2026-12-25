/** The marks a customer server's outbound proxy puts on a request it could not
 * finish. Miniflare turns an error thrown in the proxy into HTTP 500 with the
 * stack as its body, which a collector would read as the provider's own
 * answer, so the proxy answers with these marks instead. */
export const EGRESS_FAILURE_HEADER = 'x-noticeos-egress-failure';
export const EGRESS_CAUSE_HEADER = 'x-noticeos-egress-cause';
/** The length a streamed download declared. It replaces `content-length`: with
 * that header a download that breaks off leaves the Worker waiting for the rest. */
export const EGRESS_LENGTH_HEADER = 'x-noticeos-egress-length';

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
