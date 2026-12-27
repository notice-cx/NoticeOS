import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from '../browser-request-policy.mjs';
import { ACCEPT_INVITATION_PATH, EMAIL_CODE_PATHS, EMAIL_ENROLLMENT_HEADERS } from '../identity-protocol.mjs';

/** Use the native gateway with the real Host header while every connection goes
 * to the fixture's loopback socket, whatever address the server is known by.
 * `port` is that socket's, where the address names none. */
export function browser(origin, route, { method = 'GET', headers = {}, body, port } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(origin);
    const json = body === undefined ? undefined : JSON.stringify(body);
    const send = request({ hostname: '127.0.0.1', port: port ?? url.port, method, path: route,
      headers: { host: url.host, ...(method === 'GET' ? {} : { origin }),
        ...(json === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) }),
        ...headers }, signal: AbortSignal.timeout(30000) },
    reply => {
      const parts = [];
      reply.on('data', chunk => parts.push(chunk));
      reply.on('error', reject);
      reply.on('end', () => resolve({
        status: reply.statusCode, headers: reply.headers, json: () => JSON.parse(Buffer.concat(parts).toString('utf8')),
      }));
    });
    send.on('error', reject);
    send.end(json);
  });
}

/** Enroll through the invitation when one is given, otherwise sign in again. */
export async function signIn(app, workspace, invitationId, port) {
  const http = (route, options) => browser(app.publicOrigin, route, { port, ...options });
  const enrollment = invitationId ? { [EMAIL_ENROLLMENT_HEADERS.kind]: 'invitation', [EMAIL_ENROLLMENT_HEADERS.id]: invitationId } : {};
  const before = new Set(readdirSync(app.outbox));
  const email = workspace.email;
  assert.equal((await http(EMAIL_CODE_PATHS.request, { method: 'POST', body: { email }, headers: enrollment })).status, 202);
  const message = readdirSync(app.outbox).filter(file => !before.has(file))
    .map(file => JSON.parse(readFileSync(path.join(app.outbox, file), 'utf8')))
    .find(mail => mail.to === email && /\b\d{6}\.$/u.test(mail.text));
  assert.ok(message);
  const otp = message.text.match(/\b(\d{6})\.$/u)[1];
  const verified = await http(EMAIL_CODE_PATHS.verify, { method: 'POST', body: { email, otp }, headers: enrollment });
  assert.equal(verified.status, 200);
  const cookie = verified.headers['set-cookie'].map(value => value.split(';')[0]).join('; ');
  const session = (await http('/api/session', { headers: { cookie } })).json();
  const headers = { cookie, [WORKSPACE_SESSION_HEADER]: session.session.sessionId };
  if (invitationId) {
    assert.equal((await http(ACCEPT_INVITATION_PATH, { method: 'POST', body: { invitationId }, headers })).status, 200);
  }
  return { ...headers, [WORKSPACE_SELECTION_HEADER]: workspace.workspaceId };
}
