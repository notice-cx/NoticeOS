// Failure text without the address it quotes. An address can be a credential:
// Bing's carries the API key, and a calendar's or a webhook's is the secret
// itself. The runtime quotes the whole address when a request is redirected
// too often or cannot be loaded.

/** No dot in the scheme: the runtime writes "Too many redirects.https://…". */
const ADDRESS = /[a-z][a-z0-9+-]*:\/\//iu;

/** The text before its first address, or `fallback` when that leaves nothing. */
export function withoutAddress(text: string, fallback: string): string {
  const at = text.search(ADDRESS);
  return at < 0 ? text : text.slice(0, at).replace(/[\s:;,('"]+$/u, '') || fallback;
}

/** A failure saved earlier, as it may be shown. Rows an older version wrote
 * can quote Bing's address with the key in it, and history is never rewritten,
 * so each reader cleans them. Other text keeps its links: Google's say where a
 * permission is granted. */
export function savedFailureText(text: string): string {
  return /[?&]apikey=/iu.test(text) ? withoutAddress(text, 'The request failed.') : text;
}
