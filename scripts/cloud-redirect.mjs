// The old address can retain its existing tunnel route. Never forward
// cookies, enrollment links, query parameters or a request-controlled host.
import { createServer } from 'node:http';
import { isTunnelOrigin } from './customer-tunnel.mjs';

const origin = process.env.NOTICE_PREVIEW_ORIGIN;
if (!isTunnelOrigin(origin)) throw new Error('Specify the new HTTPS origin.');
const listener = createServer((request, response) => {
  const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' };
  if (request.method === 'GET' || request.method === 'HEAD') {
    response.writeHead(302, { ...headers, location: origin + '/demo' });
  } else response.writeHead(405, { ...headers, allow: 'GET, HEAD' });
  response.end();
});
listener.listen(5173, '0.0.0.0');
process.once('SIGTERM', () => listener.close());
