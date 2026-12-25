// The handover of a workspace on real containers: the app in customer mode, two
// invented customers, and deploy/cloud/hand-over-owner.sh as the operator runs it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ACCEPT_INVITATION_PATH, EMAIL_CODE_PATHS, EMAIL_ENROLLMENT_HEADERS } from '../identity-protocol.mjs';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from '../browser-request-policy.mjs';
import { REPO_ROOT } from '../test-config-isolation.mjs';
import { enrollCustomers } from './customer-restore-rehearsal.mjs';

const TO = 'new-mailbox@example.test', CONTACT = 'objections@example.test';
export const recipients = [TO, CONTACT];

export async function rehearse({ t, base, state, project, image, ownerSql, north, south, site, signIn, origin }) {
  const sql = async text => { const result = await ownerSql(text); assert.equal(result.code, 0, result.stderr); return result.stdout.trim(); };
  await enrollCustomers(sql, { north, south, site });
  const old = await signIn(south.email, south.id);
  const http = (route, headers, body) => fetch(origin + route, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(20_000),
    headers: { origin, 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const read = async headers => (await http(`/api/assets/${site}`, headers)).status;
  const outbox = path.join(state, '.local/compose-customer/customer/mail');
  const mailTo = email => fs.readdirSync(outbox).map(file => JSON.parse(fs.readFileSync(path.join(outbox, file), 'utf8'))).filter(message => message.to === email);

  const folder = path.join(base, 'server');
  fs.mkdirSync(folder, { mode: 0o700 });
  fs.symlinkSync(state, path.join(folder, 'state'));
  fs.writeFileSync(path.join(folder, 'installation.env'), `COMPOSE_PROJECT_NAME="${project}"\nNOTICEOS_APP_IMAGE="${image}"\nNOTICEOS_APP_UID="${process.getuid()}"\nNOTICEOS_TOWER_PORT="${new URL(origin).port}"\n`);
  const run = (action, who, answers = [], onInvited) => new Promise(resolve => {
    const child = spawn('sh', [path.join(REPO_ROOT, 'deploy/cloud/hand-over-owner.sh'), action, folder, who.id], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text; if (onInvited && stdout.includes('Sent the invitation')) { onInvited(); onInvited = null; } });
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    child.stdin.on('error', () => {});
    child.stdin.end(answers.map(answer => `${answer}\n`).join(''));
    child.once('close', code => { t.diagnostic(`${action}: exit ${code}\n${stdout}${stderr}`); resolve({ code, stdout, stderr }); });
  });
  const refused = async (step, text) => { const { code, stderr } = await step; assert.equal(code, 1); assert.match(stderr, text); };
  const name = who => sql(`COPY (SELECT display_name FROM noticeos.workspaces WHERE workspace_id='${who.id}') TO STDOUT`);
  const start = async (who, typed) => run('start', who, [TO, 'Ada', 'The mailbox closed.', 'ab-1', CONTACT, typed ?? await name(who)]);

  assert.match((await run('check', south)).stdout, /start would refuse: \S+ is still signed in/u);
  assert.equal((await http(EMAIL_CODE_PATHS.logout, old, {})).status, 200);
  assert.match((await run('check', south)).stdout, /^Nothing was changed\.[\s\S]*Products: Shop\.[\s\S]*start is possible\.\n$/u);
  await refused(start(south, 'Another name'), /Nothing was changed/u);
  assert.equal(mailTo(CONTACT).length, 0);
  assert.equal((await start(south)).code, 0);
  assert.deepEqual([mailTo(CONTACT).length, mailTo(TO).length], [1, 0]);
  await refused(run('finish', south, [await name(south)]), /The 2 days are not over/u);
  const twoDaysPass = () => sql(`UPDATE noticeos.config_changes SET changed_at = changed_at - interval '48 hours' WHERE document_key='owner-handover'`);
  await twoDaysPass();

  // The new person opens the link and enters the code from their mailbox while finish waits.
  let joined;
  const finished = await run('finish', south, [await name(south)], () => {
    joined = (async () => {
      const id = new URL(mailTo(TO)[0].text.replace('Join your workspace: ', '')).hash.slice('#invitation='.length);
      const enrollment = { [EMAIL_ENROLLMENT_HEADERS.kind]: 'invitation', [EMAIL_ENROLLMENT_HEADERS.id]: id };
      assert.equal((await http(EMAIL_CODE_PATHS.request, enrollment, { email: TO })).status, 202);
      const otp = mailTo(TO).map(message => message.text.match(/\b([0-9]{6})\.$/u)?.[1]).find(Boolean);
      const verified = await http(EMAIL_CODE_PATHS.verify, enrollment, { email: TO, otp });
      assert.equal(verified.status, 200);
      const cookie = verified.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      const { session } = await (await http('/api/session', { cookie })).json();
      const headers = { cookie, [WORKSPACE_SESSION_HEADER]: session.sessionId };
      assert.equal((await http(ACCEPT_INVITATION_PATH, headers, { invitationId: id })).status, 200);
      return { ...headers, [WORKSPACE_SELECTION_HEADER]: south.id };
    })();
    joined.catch(() => {});
  });
  assert.equal(finished.code, 0, finished.stderr);
  assert.match(finished.stdout, /decided by Ada, task ab-1\.[\s\S]*Told: [\s\S]*Before you go on, look for an objection[\s\S]*is the only owner\./u);
  assert.deepEqual([await read(await joined), await read(old)], [200, 403]);
  assert.equal(await sql(`COPY (SELECT string_agg(u.email || ' ' || m.role, ', ') FROM noticeos_identity.auth_member m JOIN noticeos_identity.auth_user u ON u.id=m.user_id WHERE m.organization_id='${south.id}') TO STDOUT`), `${TO} owner`);

  // The other owner signs in and out during the two days, and that ends the handover. So does a written objection.
  assert.equal((await start(north)).code, 0);
  await sql('DELETE FROM noticeos_identity.auth_rate_limit');
  assert.equal((await http(EMAIL_CODE_PATHS.logout, await signIn(north.email, north.id), {})).status, 200);
  await twoDaysPass();
  await refused(run('finish', north, [await name(north)]), /signed in on [\s\S]*The handover is over\.[\s\S]*is the only owner\. Everybody in it has the role they had before\./u);
  assert.equal((await start(north)).code, 0);
  const stopped = await run('stop', north, ['Bo', 'The owner wrote that they can read their email.']);
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.match(stopped.stdout, /had not joined\. \S+ is the only owner\./u);
  await refused(run('finish', north, [await name(north)]), /No handover is running/u);
}
