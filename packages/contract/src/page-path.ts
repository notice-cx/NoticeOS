// Every runtime that loads this has URL; this package compiles without its types.
declare const URL: new (url: string) => { readonly pathname: string; readonly search: string };

/** A page's address without its host: how the checks and the Tower name one page. */
export function pagePath(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}` || '/';
  } catch {
    return url;
  }
}
