import { isIP } from 'node:net';

// Only the private Compose declaration can opt into a TLS-terminating
// tunnel. Neither a forwarded host nor the port on the socket sets the URL.
export function isTunnelOrigin(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  const name = url.hostname;
  return url.protocol === 'https:' && value === url.origin && !url.port && !isIP(name)
    && name.length <= 253 && name.includes('.') && !/\.(?:local|localhost)$/u.test(name)
    && name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label));
}

// The public Host has already been matched exactly. Reject contradictory
// proxy evidence before dispatch. Forwarded addresses are never trusted.
export function tunnelHeadersMatch(url, headers) {
  const matches = (key, expected) => headers[key] === undefined || headers[key] === expected;
  return matches('origin', url.origin) && matches('x-forwarded-host', url.host)
    && matches('x-forwarded-proto', 'https') && matches('x-forwarded-port', '443')
    && headers.forwarded === undefined && headers['cf-worker'] === undefined;
}
