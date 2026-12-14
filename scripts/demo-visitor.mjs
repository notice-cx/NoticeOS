// The hosted server and the rehearsal each keep pages and their
// snapshots separate so opening a page can't spend its data read.
const visitsPerSecond = 8;
const previewBurst = 48;

function allowance(now, capacity) {
  let tokens = capacity, last = now();
  return () => {
    const time = now();
    tokens = Math.min(capacity, tokens + (time - last) * visitsPerSecond / 1000);
    last = time;
    if (tokens < 1) return false;
    tokens--;
    return true;
  };
}

export function visitorLimit({ now = () => performance.now(), previewOnly = false } = {}) {
  // Only the isolated preview can admit a room at once. It refills at the
  // same rate as the rehearsal and the shared customer server.
  const capacity = previewOnly === true ? previewBurst : visitsPerSecond;
  const page = allowance(now, capacity), snapshot = allowance(now, capacity);
  return (method, { pathname, search }) => {
    if (method !== 'GET' && method !== 'HEAD') return;
    if (!/^\/demo(?:\/|$)/u.test(pathname) || /^\/demo\/present(?:\/|$)/u.test(pathname)) return;
    if (pathname === '/demo/') return; // Count the destination of the redirect once.
    if (pathname.startsWith('/demo/data/')) {
      // The presenter and invalid requests still go through their own checks.
      if (pathname !== '/demo/data/public' || method !== 'GET' || search || snapshot()) return;
    } else if (page()) return;
    return new Response('The demo is busy. Refresh in a second.', {
      status: 429, headers: { 'retry-after': '1', 'cache-control': 'no-store' },
    });
  };
}

// Workspace links and the demo start from the same hosted document. A
// transformed response cannot reuse validators from the unmarked build.
export async function cloudDocument(method, reply) {
  if (method !== 'GET' || !reply.ok || !reply.headers.get('content-type')?.startsWith('text/html')) return reply;
  const headers = new Headers(reply.headers);
  for (const name of ['content-length', 'content-encoding', 'etag', 'last-modified']) headers.delete(name);
  headers.set('cache-control', 'no-store');
  const html = (await reply.text()).replace('<head>', '<head><meta name="notice-cloud" content="demo">');
  return new Response(html, { headers });
}
