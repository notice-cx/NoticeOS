import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from '../browser-request-policy.mjs';
import { EMAIL_CODE_PATHS } from '../identity-protocol.mjs';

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
  const agentReads = async () => (await http('/api/mcp', { headers: { authorization: `Bearer ${agent}` },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_properties', arguments: { workspace: workspace.workspaceId } } } })).status;

  await assert.rejects(start(), /is still signed in somewhere/u);
  const session = { cookie: owner.cookie, [WORKSPACE_SESSION_HEADER]: owner.sessionId, [WORKSPACE_SELECTION_HEADER]: workspace.workspaceId };
  assert.equal((await http(EMAIL_CODE_PATHS.logout, { headers: session, body: {} })).status, 200);
  await start();
  assert.deepEqual([messagesTo(workspace.email).filter(message => message.text.includes(to)).length, messagesTo(contact).length, messagesTo(to).length], [1, 1, 0]);
  await assert.rejects(run('finish', [name]), /The 2 days are not over/u);
  assert.equal(await agentReads(), 200, 'the waiting changes nobody’s access');
  db.cluster.run(`UPDATE noticeos.config_changes SET changed_at = changed_at - interval '48 hours' WHERE document_key='${HANDOVER_RECORD}';`);

  const invited = new Promise(resolve => { waiting.push(resolve); });
  const [finished, joined] = await Promise.all([run('finish', [name], { waitMinutes: 1 }),
    invited.then(() => signUp({ email: to, url: messagesTo(to)[0].text.replace('Join your workspace: ', '') }))]);
  assert.deepEqual(finished, { joined: true });
  assert.equal((await (await readSession(joined.cookie, workspace.workspaceId)).json()).selectedWorkspace.role, 'owner');
  assert.equal(await agentReads(), 401, 'the old owner’s agent is cut off');

  // Whoever reads the old mailbox later can still sign in, and finds no workspace.
  db.cluster.run('DELETE FROM noticeos_identity.auth_rate_limit');
  const before = new Set(messagesTo(workspace.email).map(message => message.text));
  assert.equal((await http(EMAIL_CODE_PATHS.request, { body: { email: workspace.email } })).status, 202);
  const otp = messagesTo(workspace.email).find(message => !before.has(message.text)).text.match(/\b([0-9]{6})\.$/u)[1];
  const back = await http(EMAIL_CODE_PATHS.verify, { body: { email: workspace.email, otp } });
  assert.equal(back.status, 200);
  const cookie = back.headers.getSetCookie().map(item => item.split(';')[0]).join('; ');
  assert.deepEqual((await (await readSession(cookie)).json()).workspaces, []);
}
