// This allowance is for the loopback rehearsal only. Keep pages and their
// snapshots separate so opening a page can't spend its data read.
const visitsPerSecond = 8;

function allowance(now) {
  let tokens = visitsPerSecond, last = now();
  return () => {
    const time = now();
    tokens = Math.min(visitsPerSecond, tokens + (time - last) * visitsPerSecond / 1000);
    last = time;
    if (tokens < 1) return false;
    tokens--;
    return true;
  };
}

export function visitorLimit(now = () => performance.now()) {
  const page = allowance(now), snapshot = allowance(now);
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
