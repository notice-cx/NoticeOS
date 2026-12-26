import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from '../browser-request-policy.mjs';
import { EMAIL_CODE_PATHS, EMAIL_ENROLLMENT_HEADERS } from '../identity-protocol.mjs';

/** Hands `workspace` from `owner` to a new address while the server runs. The
 * new person joins the way every invited person does, through `signUp`.
 * `agent` is the token of an agent the old owner allowed. The test itself loads
 * the command, because no other file may. */
export async function verifyOwnerHandover({ command: { HANDOVER_RECORD, handoverMail, handOver }, folder, db, outbox, origin, http, readSession, signUp, workspace, owner, agent }) {
  const to = 'new-mailbox@example.test', contact = 'objections@example.test';
  const settings = path.join(folder, 'handover-settings.json');
  fs.writeFileSync(settings, JSON.stringify({ mailRecipients: [workspace.email, to, contact] }));
  const mail = handoverMail(settings, outbox, { address: origin });
  const said = [], waiting = [];
  const messagesTo = email => fs.readdirSync(outbox).map(file => JSON.parse(fs.readFileSync(path.join(outbox, file), 'utf8'))).filter(message => message.to === email);
  const run = (action, answers = [], options = {}) => handOver(action, { live: db.cluster, workspaceId: workspace.workspaceId, mail, pause: 200,
    ask: async () => answers.shift() ?? '', say: line => { said.push(line); if (line.startsWith('Sent the invitation')) waiting.shift()?.(); }, ...options });
  const [{ name }] = db.cluster.sql(`SELECT display_name AS name FROM noticeos.workspaces WHERE workspace_id='${workspace.workspaceId}'`);
  const start = () => run('start', [to, 'Ada', 'The mailbox closed.', 'ab-1', contact, name]);
  const twoDaysPass = () => db.cluster.run(`UPDATE noticeos.config_changes SET changed_at = changed_at - interval '48 hours' WHERE document_key='${HANDOVER_RECORD}';`);
  const signIn = async (email, headers = {}) => {
    db.cluster.run('DELETE FROM noticeos_identity.auth_rate_limit');
    const before = new Set(messagesTo(email).map(message => message.text));
    assert.equal((await http(EMAIL_CODE_PATHS.request, { headers, body: { email } })).status, 202);
    const otp = messagesTo(email).find(message => !before.has(message.text))?.text.match(/\b([0-9]{6})\.$/u)[1];
    if (!otp) return null;
    const verified = await http(EMAIL_CODE_PATHS.verify, { headers, body: { email, otp } });
    assert.equal(verified.status, 200);
    const cookie = verified.headers.getSetCookie().map(item => item.split(';')[0]).join('; ');
    const { session, workspaces } = await (await readSession(cookie)).json();
    return { cookie, workspaces, sessionId: session.sessionId };
  };
  const signOut = async ({ cookie, sessionId }) => assert.equal((await http(EMAIL_CODE_PATHS.logout, { body: {},
    headers: { cookie, [WORKSPACE_SESSION_HEADER]: sessionId, [WORKSPACE_SELECTION_HEADER]: workspace.workspaceId } })).status, 200);
  const agentReads = async () => (await http('/api/mcp', { headers: { authorization: `Bearer ${agent}` },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_properties', arguments: { workspace: workspace.workspaceId } } } })).status;

  // The owner used Notice nearly 7 days ago. Using it again keeps them signed in, and start waits until they are not.
  const left = () => Math.round(db.cluster.sql(`SELECT extract(epoch FROM expires_at - now()) / 3600 AS hours FROM noticeos_identity.auth_session WHERE id='${owner.sessionId}'`)[0].hours);
  db.cluster.run(`UPDATE noticeos_identity.auth_session SET expires_at = now() + interval '1 hour' WHERE id='${owner.sessionId}'`);
  assert.equal((await readSession(owner.cookie, workspace.workspaceId)).status, 200);
  assert.equal(left(), 1);
  const used = await http('/api/session', { body: {}, headers: { cookie: owner.cookie, [WORKSPACE_SESSION_HEADER]: owner.sessionId, [WORKSPACE_SELECTION_HEADER]: workspace.workspaceId } });
  assert.deepEqual([used.status, used.headers.getSetCookie().map(item => item.split(';')[0]).join('; '), left()], [204, owner.cookie, 168]);
  await assert.rejects(start(), /is still signed in somewhere/u);
  await signOut(owner);
  await start();
  assert.deepEqual([messagesTo(workspace.email).filter(message => message.text.includes(to)).length, messagesTo(contact).length, messagesTo(to).length], [1, 1, 0]);
  await assert.rejects(run('finish', [name]), /The 2 days are not over/u);
  assert.equal(await agentReads(), 200, 'the waiting changes nobody’s access');

  // The old owner signs in, as the message asks, and signs out again.
  await signOut(await signIn(workspace.email));
  twoDaysPass();
  await assert.rejects(run('finish', [name]), new RegExp(`signed in on [\\s\\S]*The handover is over\\.[\\s\\S]*${workspace.email} is the only owner\\.`, 'u'));
  assert.equal(await agentReads(), 200);

  // The link works only while finish waits.
  await start(); twoDaysPass();
  assert.deepEqual(await run('finish', [name], { waitMinutes: 0 }), { joined: false });
  const link = messagesTo(to)[0].text.replace('Join your workspace: ', '');
  assert.equal(await signIn(to, { [EMAIL_ENROLLMENT_HEADERS.kind]: 'invitation', [EMAIL_ENROLLMENT_HEADERS.id]: new URL(link).hash.slice('#invitation='.length) }), null, 'no code is sent for a link that has ended');

  const invited = new Promise(resolve => { waiting.push(resolve); });
  const [finished, joined] = await Promise.all([run('finish', [name], { waitMinutes: 1 }),
    invited.then(() => signUp({ email: to, url: link }))]);
  assert.deepEqual(finished, { joined: true });
  assert.equal((await (await readSession(joined.cookie, workspace.workspaceId)).json()).selectedWorkspace.role, 'owner');
  assert.equal(await agentReads(), 401, 'the old owner’s agent is cut off');

  // Whoever reads the old mailbox later can still sign in, and finds no workspace.
  assert.deepEqual((await signIn(workspace.email)).workspaces, []);
}
