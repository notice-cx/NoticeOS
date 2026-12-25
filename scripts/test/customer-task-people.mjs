import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { WORKSPACE_SELECTION_HEADER, WORKSPACE_SESSION_HEADER } from '../browser-request-policy.mjs';
import { hostedTaskAuthorization } from '../hosted-task-request.mjs';
import { ACCEPT_INVITATION_PATH, EMAIL_CODE_PATHS, EMAIL_ENROLLMENT_HEADERS, MEMBERSHIP_PATH, PERSONAL_PROFILE_PATH } from '../identity-protocol.mjs';

/** Two people file, edit, claim and comment on one task. The task page, its
 * history, the list and the change feed name them, until one leaves. */
export async function assertTaskPeople({ http, outbox, cluster, owner, workspaceId, email, id, other, otherNtasks }) {
  const answer = async (route, options, status = 200) => {
    const response = await http(route, options), text = await response.text();
    assert.equal(response.status, status, `${route}: ${text}`);
    assert.doesNotMatch(text, /@example\.test/u, `${route} names no email address`);
    return JSON.parse(text);
  };
  const setName = (headers, displayName) => http(PERSONAL_PROFILE_PATH, { method: 'PATCH', headers, body: { displayName } })
    .then(response => assert.equal(response.status, 200));
  await setName(owner.headers, 'Ada Example');
  await setName(other.headers, 'Owner Elsewhere');

  const members = body => http(MEMBERSHIP_PATH, { headers: owner.headers, body });
  const invited = await members({ kind: 'invite', email, role: 'operator' });
  assert.equal(invited.status, 200, await invited.clone().text());
  const { invitationId } = await invited.json();
  const enrollment = { [EMAIL_ENROLLMENT_HEADERS.kind]: 'invitation', [EMAIL_ENROLLMENT_HEADERS.id]: invitationId };
  // Every person of this fixture signs in from one loopback address.
  cluster.run(`DELETE FROM noticeos_identity.auth_rate_limit
    WHERE key LIKE '%|/email-otp/send-verification-otp' OR key LIKE '%|/sign-in/email-otp'`);
  assert.equal((await http(EMAIL_CODE_PATHS.request, { body: { email }, headers: enrollment })).status, 202);
  const otp = readdirSync(outbox).map(file => JSON.parse(readFileSync(path.join(outbox, file), 'utf8')))
    .find(mail => mail.to === email && /\b\d{6}\.$/u.test(mail.text))?.text.match(/\b(\d{6})\.$/u)?.[1];
  assert.ok(otp);
  const verified = await http(EMAIL_CODE_PATHS.verify, { body: { email, otp }, headers: enrollment });
  assert.equal(verified.status, 200);
  const cookie = verified.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const { session } = await (await http('/api/session', { headers: { cookie } })).json();
  const signedIn = { cookie, [WORKSPACE_SESSION_HEADER]: session.sessionId };
  assert.equal((await http(ACCEPT_INVITATION_PATH, { body: { invitationId }, headers: signedIn })).status, 200);
  const teammate = { cookie, authorization: `Bearer ${hostedTaskAuthorization(workspaceId, session.sessionId, null)}` };

  const { projectId } = owner, task = `/api/tasks/${id}`;
  await answer(task, { method: 'PATCH', headers: teammate, body: { projectId, title: 'Check the signup report twice' } });
  const { task: { assignee: ben } } = await answer(task, { method: 'PATCH', headers: teammate, body: { projectId, claim: true } });
  await answer(`${task}/comments`, { headers: teammate, body: { projectId, text: 'Checked once.' } });
  await answer(`${task}/comments`, { headers: owner.board, body: { projectId, text: 'Please check it again.' } });
  const names = body => Object.fromEntries(body.actors.map(actor => [actor.principalId, actor.displayName]));
  const pages = [`${task}?project=${projectId}`, `${task}/history?project=${projectId}`, `/api/tasks?project=${projectId}`, '/api/changes?after=0'];
  const detail = await answer(pages[0], { headers: owner.board });
  const ada = detail.task.filedBy;
  assert.match(ada, /^service:.+\/tower:[0-9a-f-]{36}$/u);
  assert.notEqual(ada, ben);
  assert.deepEqual(detail.comments.map(comment => comment.author), [ben, ada]);
  // An account with no name yet has a plain label, never its email address.
  assert.deepEqual(names(detail), { [ada]: 'Ada Example', [ben]: 'Workspace member' });
  await setName({ ...signedIn, [WORKSPACE_SELECTION_HEADER]: workspaceId }, 'Ben Example');
  for (const headers of [owner.board, teammate]) for (const page of pages) {
    assert.deepEqual(names(await answer(page, { headers })), { [ada]: 'Ada Example', [ben]: 'Ben Example' }, page);
  }

  // Another workspace that records the same account gets no name for it.
  const planted = await otherNtasks.call('POST', '/api/tasks', { onBehalfOf: ada.slice(ada.indexOf('/tower:') + 1),
    body: { projectId: other.projectId, title: 'Filed for an account of another workspace' } });
  assert.equal(planted.status, 200, JSON.stringify(planted.body));
  const elsewhere = await answer(`/api/tasks/${planted.body.id}?project=${other.projectId}`, { headers: other.board });
  assert.deepEqual(names(elsewhere), { [elsewhere.task.filedBy]: 'Former member' });
  assert.ok(elsewhere.task.filedBy.endsWith(ada.slice(ada.indexOf('/tower:'))));

  const { items } = await (await members({ kind: 'list', collection: 'members' })).json();
  assert.equal((await members({ kind: 'remove', memberId: items.find(item => item.email === email).id })).status, 200);
  assert.equal((await http(pages[0], { headers: teammate })).status, 403);
  assert.deepEqual(names(await answer(pages[0], { headers: owner.board })), { [ada]: 'Ada Example', [ben]: 'Former member' });
}
