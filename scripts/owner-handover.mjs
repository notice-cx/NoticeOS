// Hands one customer's workspace from its only owner, whose mailbox is lost, to
// a new address, after the server's owner decided it in a video call.
// deploy/cloud/hand-over-owner.sh starts it with the database and settings it
// needs; deploy/cloud/lost-mailbox.md is the operator's guide.
//
// `start` writes to the old address and every member. `finish` works from two
// to six days later. It invites the new address, which joins as a viewer through
// its own emailed code. One step then makes it the owner and removes the old
// one, so the two are never owners together. A sign-in of the old owner after
// the message ends the handover, also one that was signed out again, and so
// does `stop`. Using Notice only moves the end of a sign-in, so it never looks
// like a new one.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { endAgentAccess } from './end-agent-access.mjs';
import { emailEnrollmentUrl } from './identity-protocol.mjs';
import { localMailbox, MAIL_SENDER, readLocalIdentityMail, smtpIdentityMail } from './local-identity-mail.mjs';
import { findPsql } from './postgres-tools.mjs';
import { PsqlError } from './psql-session.mjs';
import { restoreSession } from './workspace-database.mjs';

export class HandoverRefused extends Error {}
const refuse = message => { throw new HandoverRefused(message); };

/** Where the steps of every handover are recorded, in noticeos.config_changes. */
export const HANDOVER_RECORD = 'owner-handover';
export const WAIT_HOURS = 48;
/** The last moment for `finish`. A sign-in lasts at least 7 days, so every one made after the message is still on record then. */
export const LAST_HOURS = 144;
/** Who a step names when nobody decided it: the command itself. */
const COMMAND = 'hand-over-owner.sh';
const HOUR = 3_600_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z0-9-]+$/u;

const literal = value => `'${String(value).replaceAll("'", "''")}'`;
const clean = text => String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, ' ').trim();
const moment = at => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** Everything a decision rests on, as one text, so that a change made in the meantime is noticed. */
const factsOf = workspaceId => `SELECT jsonb_build_object('name', w.display_name, 'status', w.status,
    'members', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'person', u.id, 'email', lower(u.email), 'role', m.role)
        ORDER BY m.created_at, m.id), '[]') FROM noticeos_identity.auth_member m JOIN noticeos_identity.auth_user u ON u.id = m.user_id WHERE m.organization_id = w.workspace_id),
    'signIns', (SELECT coalesce(jsonb_object_agg(s.person, jsonb_build_object('last', s.last, 'until', s.until)), '{}') FROM (
        SELECT user_id AS person, max(created_at) AS last, max(expires_at) FILTER (WHERE expires_at > now()) AS until FROM noticeos_identity.auth_session
          WHERE user_id IN (SELECT m.user_id FROM noticeos_identity.auth_member m WHERE m.organization_id = w.workspace_id AND m.role = 'owner')
            OR user_id::text IN (SELECT c.ops -> 0 -> 'from' ->> 'person' FROM noticeos.config_changes c WHERE c.workspace_id = w.workspace_id AND c.document_key = '${HANDOVER_RECORD}')
          GROUP BY user_id) s),
    'invitations', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'email', lower(i.email), 'role', i.role, 'until', i.expires_at) ORDER BY i.created_at, i.id), '[]')
        FROM noticeos_identity.auth_invitation i WHERE i.organization_id = w.workspace_id AND i.status = 'pending' AND i.expires_at > now()),
    'spent', (SELECT coalesce(jsonb_agg(i.id ORDER BY i.id), '[]') FROM noticeos_identity.auth_invitation i WHERE i.organization_id = w.workspace_id AND i.status <> 'pending'
        AND i.id::text IN (SELECT c.ops -> 0 ->> 'invitation' FROM noticeos.config_changes c WHERE c.workspace_id = w.workspace_id AND c.document_key = '${HANDOVER_RECORD}')),
    'steps', (SELECT coalesce(jsonb_agg(c.ops -> 0 || jsonb_build_object('at', c.changed_at, 'reason', c.reason, 'by', c.actor) ORDER BY c.version_after), '[]')
        FROM noticeos.config_changes c WHERE c.workspace_id = w.workspace_id AND c.document_key = '${HANDOVER_RECORD}'))::text AS facts
  FROM noticeos.workspaces w WHERE w.workspace_id = '${workspaceId}'`;

function read(live, workspaceId) {
  const [row] = live.sql(factsOf(workspaceId));
  if (!row) refuse('This server has no workspace with that id.');
  const facts = JSON.parse(row.facts);
  return { ...facts, name: clean(facts.name), seen: createHash('md5').update(row.facts).digest('hex'), owners: facts.members.filter(member => member.role === 'owner') };
}
const clock = live => new Date(live.sql("SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS now")[0].now).getTime();

/** The handover that has begun and not ended, or null. */
function runningHandover(steps) {
  const from = steps.findLastIndex(step => step.step === 'start');
  if (from < 0 || steps.slice(from).some(({ step }) => step === 'finish' || step === 'stop')) return null;
  const at = new Date(steps[from].at).getTime();
  return { ...steps[from], opens: at + WAIT_HOURS * HOUR, closes: at + LAST_HOURS * HOUR, invitation: steps.slice(from).findLast(step => step.step === 'invite')?.invitation };
}

/** What shows that the old owner can still get in, or null: a sign-in after the
 * message, whether or not it is still open, or an earlier one that is open.
 * `start` needs them signed out everywhere, so the second happens only when the
 * earlier one was renewed at the moment it ran out. */
function objects({ signIns }, { from, to, signedInBefore }) {
  const { last, until } = signIns[from.person] ?? {};
  if (last && new Date(last) > new Date(signedInBefore ?? 0)) return `${from.email} signed in on ${moment(last)}, after the message about ${to}. So they can read their email.`;
  return until ? `${from.email} is still signed in somewhere, since ${moment(last)}. In that browser they can invite their new address as an owner themselves.` : null;
}

/** The messages that went out without the 2 days beginning, or null. */
const waitingToBegin = ({ steps }) => steps.at(-1)?.step === 'send' ? steps.at(-1) : null;

/** The old owner's answer to such messages, or null. */
function answered(facts) {
  const sent = waitingToBegin(facts);
  return sent && objects(facts, sent);
}

/** Why a handover cannot begin, or null. */
function obstacle({ status, owners, signIns, invitations }) {
  if (status !== 'active') return `The workspace is ${status}, so nobody can sign in to it.`;
  if (owners.length !== 1) return owners.length ? `It has ${owners.length} owners. Another owner can invite the new address under Settings, Members.` : 'It has no owner.';
  const [owner] = owners;
  const until = signIns[owner.person]?.until;
  if (until) return `${owner.email} is still signed in somewhere, until ${moment(until)} or longer if that browser is used. There they can invite their new address as an owner themselves.`;
  const pending = invitations.filter(invitation => invitation.role === 'owner');
  return pending.length ? `An invitation as an owner is waiting for ${pending.map(invitation => invitation.email).join(', ')}.` : null;
}

/** One transaction, refused when anything the decision rests on has changed.
 * Its locks are taken in the order sign-in and membership changes take them. */
function change(live, workspaceId, { seen, email, statements = [], deadline, step: { by, reason, ...step } }) {
  // now() is fixed when the transaction starts, even if the locks take it past the deadline.
  const withinTime = deadline ? [`DO $$ BEGIN IF clock_timestamp() >= ${literal(new Date(deadline.closes).toISOString())}::timestamptz
    THEN RAISE EXCEPTION 'handover expired'; END IF; END $$;`] : [];
  try {
    live.run(['BEGIN;', "SET LOCAL lock_timeout = '15s';",
      `DO $$ BEGIN PERFORM pg_advisory_xact_lock(hashtextextended(convert_from(decode('${Buffer.from(email).toString('hex')}', 'hex'), 'UTF8'), 7349));
  PERFORM FROM noticeos_identity.auth_organization WHERE id = '${workspaceId}' FOR UPDATE;
  PERFORM FROM noticeos.workspaces WHERE workspace_id = '${workspaceId}' FOR UPDATE;
  IF (SELECT md5(facts) FROM (${factsOf(workspaceId)}) f) IS DISTINCT FROM '${seen}' THEN RAISE EXCEPTION 'handover facts changed'; END IF; END $$;`,
      ...withinTime,
      ...statements,
      `INSERT INTO noticeos.config_changes (workspace_id, document_key, ops, reason, actor, version_before, version_after, changed_at)
        SELECT '${workspaceId}', '${HANDOVER_RECORD}', ${literal(JSON.stringify([step]))}::jsonb, ${literal(reason)}, ${literal(by)}, n, n + 1, clock_timestamp()
          FROM (SELECT coalesce(max(version_after), 0) AS n FROM noticeos.config_changes WHERE workspace_id = '${workspaceId}' AND document_key = '${HANDOVER_RECORD}') last;`,
      ...withinTime,
      'COMMIT;'].join('\n'));
  } catch (error) {
    if (deadline && error instanceof PsqlError && /handover expired/u.test(error.message)) expireCurrent(live, workspaceId, deadline);
    if (error instanceof PsqlError && /handover facts changed|lock timeout/u.test(error.message)) refuse('The workspace changed at the same moment. Nothing was changed by this step. Run the same command again.');
    throw error;
  }
}

/** Sends as the app does: through its mail service, or into the mailbox folder of an installation that only lists recipients. */
export function handoverMail(settings, mailbox, { address, launch } = {}) {
  let declared;
  try { declared = JSON.parse(fs.readFileSync(settings, 'utf8')); } catch { refuse("The server's customer-runtime.json cannot be read, and it says how mail is sent."); }
  const listed = declared.mailRecipients?.map(email => email.toLowerCase());
  const accepts = email => !listed || listed.includes(email);
  const origin = declared.towerOrigin ?? address;
  if (!origin) refuse("The server's customer-runtime.json names no address of the app (towerOrigin).");
  const rest = { origin, accepts, demo: declared.demoWorkspaceId };
  if (declared.mailDelivery === undefined) {
    if (!listed || !mailbox) refuse('This server has no mail service, so nobody could be told.');
    return { ...rest, from: MAIL_SENDER, deliver: localMailbox(mailbox, accepts) };
  }
  let relay;
  try { relay = readLocalIdentityMail(declared.mailDelivery, settings); } catch { refuse('The file with the mail service of this server cannot be read.'); }
  return { ...rest, from: relay.from, deliver: smtpIdentityMail(relay, accepts, { launch }) };
}

export const noticeText = ({ name, from, to, contact, origin, until }) => `Someone asked us to make ${to} the owner of the workspace "${name}". We were told that its only owner, ${from}, can no longer read their email.

If this is wrong, reply to this message or write to ${contact} within 2 days, by ${moment(until)}. One objection ends the handover. If you are ${from}, please also sign in at ${origin}/sign-in. That shows that you can read your email, and it ends the handover too.

If nobody objects, ${to} can become the owner after that. ${from} is then removed from the workspace and signed out, and the agents they allowed lose their access. The products, reports and settings stay as they are.`;

function stepLine(step) {
  const what = { send: `Sent the messages: ${step.from?.email} to ${step.to}. Task ${step.task}.`, start: `Began: ${step.from?.email} to ${step.to}. Task ${step.task}.`, invite: `Invited ${step.to}.`, close: `${step.to} did not join in time, and the link stopped working.`,
    finish: `Done: ${step.to} is the owner, ${step.from?.email} was removed.`, stop: 'Ended without a handover.' }[step.step];
  return `  ${moment(step.at)}. ${what} By ${step.by}. ${step.reason}`;
}
const waitingLine = invitations => `Waiting invitations that still work: ${invitations.map(({ email, role, until }) => `${email} (${role}, until ${moment(until)})`).join(', ')}.`;
const untold = contact => `Nobody in the workspace could be told. Only ${contact} got the message, so nobody there knows that they can object.`;

/** Whether a person is signed in, or when they last signed in. */
function signInOf({ signIns }, person) {
  const { last, until } = signIns[person] ?? {};
  return until ? `signed in until ${moment(until)}, or longer if Notice is used` : `signed out everywhere, ${last ? `last signed in ${moment(last)}` : 'with no sign-in on record'}`;
}

/** What was decided, who was told, and what speaks against going on. */
function standing(live, facts, handover) {
  const { from, to, by, reason, task, contact, people } = handover, joined = facts.members.find(member => member.email === to);
  const emails = new Map(live.sql(`SELECT id, lower(email) AS email FROM noticeos_identity.auth_user WHERE id IN (${people.map(({ person }) => literal(person)).join(', ')})`).map(row => [row.id, row.email]));
  const list = told => people.filter(row => row.told === told).map(row => emails.get(row.person) ?? 'a deleted account').join(', ');
  const objection = objects(facts, handover);
  return [`The handover from ${from.email} to ${to}: decided by ${by}, task ${task}. ${reason}`,
    `The messages went out ${moment(handover.at)}. finish works from ${moment(handover.opens)} until ${moment(handover.closes)}.`,
    ...(list(true) ? [`Told: ${list(true)}.`] : [untold(contact)]),
    ...(list(false) ? [`Not told, because the mail service refused the message: ${list(false)}.`] : []),
    ...(objection ? [`${objection} That ends the handover: run stop.`] : []),
    ...(joined ? [`${to} has joined as ${joined.role} and can read the products, revenue and costs. Run finish or stop today.`] : [])];
}

/** One sentence about the owners and the rest, from a new look at the workspace. */
function look(live, workspaceId, handover) {
  const { members, owners, invitations } = read(live, workspaceId);
  const [owner] = owners, before = new Map(handover.people.map(({ person, role }) => [person, role]));
  const changed = [...members.filter(member => before.get(member.person) !== member.role).map(member => `${member.email} is ${member.role} now`),
    ...(handover.people.every(({ person }) => members.some(member => member.person === person)) ? [] : ['somebody who was in it is gone'])];
  return { changed, sentences: [owners.length === 1 ? `${owner.email} is the only owner.` : owners.length ? `Its owners are ${owners.map(member => member.email).join(', ')}.` : 'The workspace has no owner.',
    ...(invitations.length ? [waitingLine(invitations)] : [])] };
}

function check({ live, workspaceId, mail, say }) {
  const facts = read(live, workspaceId), handover = runningHandover(facts.steps), [owner] = facts.owners;
  const person = handover?.from.person ?? owner?.person;
  const [others] = person ? live.sql(`SELECT (SELECT string_agg(w.display_name || ' (' || m.role || ')', ', ' ORDER BY w.display_name) FROM noticeos_identity.auth_member m
      JOIN noticeos.workspaces w ON w.workspace_id = m.organization_id WHERE m.user_id = ${literal(person)} AND m.organization_id <> '${workspaceId}') AS workspaces,
    (SELECT count(*) FROM noticeos_identity.auth_oauth_consent WHERE user_id = ${literal(person)}) AS agents`) : [{ workspaces: null, agents: '0' }];
  const [has] = live.sql(`SELECT (SELECT string_agg(display_name, ', ' ORDER BY display_name) FROM noticeos.assets WHERE workspace_id = '${workspaceId}' AND NOT is_os) AS products,
    (SELECT string_agg(provider, ', ' ORDER BY provider) FROM noticeos.integration_connections WHERE workspace_id = '${workspaceId}') AS connections`);
  const unable = facts.members.map(member => member.email).filter(email => !mail.accepts(email));
  const why = mail.demo === workspaceId ? 'This is the public demo.' : answered(facts) ?? obstacle(facts);
  say(['Nothing was changed.', `Workspace: ${facts.name} (${facts.status}).`,
    `Products: ${has.products ? clean(has.products) : 'none'}. Connections: ${has.connections ?? 'none'}.`,
    ...facts.members.map(member => `  ${member.email}, ${member.role}${member.role === 'owner' ? `, ${signInOf(facts, member.person)}` : ''}`),
    ...(facts.invitations.length ? [waitingLine(facts.invitations)] : []),
    `Agents the owner allowed: ${others.agents}. Their other workspaces: ${others.workspaces ? clean(others.workspaces) : 'none'}.`,
    `Mail is sent from ${mail.from}.${unable.length ? ` It cannot be sent to ${unable.join(', ')}, because customer-runtime.json lists other recipients.` : ''}`,
    ...(facts.steps.length ? ['Handovers so far:', ...facts.steps.map(stepLine)] : []),
    ...(handover ? ['A handover is running.', ...standing(live, facts, handover), ...(clock(live) < handover.closes ? [] : ['Its last day has passed. stop, finish or start ends it.'])]
      : [...(waitingToBegin(facts) ? ['The messages went out, and the 2 days have not begun.'] : []), why ? `start would refuse: ${why}` : 'start is possible.'])].join('\n'));
  return { facts, handover, obstacle: why };
}

async function start({ live, workspaceId, mail, ask, say }) {
  const facts = read(live, workspaceId), handover = runningHandover(facts.steps);
  if (mail.demo === workspaceId) refuse('This is the public demo. Nothing was changed.');
  if (handover && clock(live) >= handover.closes) runOut(live, workspaceId, facts, handover);
  if (handover) refuse(`A handover to ${handover.to} is already running. Use finish from ${moment(handover.opens)}, or stop.`);
  /** Ends it when the old owner signed in after a message, also one of an earlier start that did not begin the 2 days. */
  const heed = now => {
    const answer = answered(now);
    if (!answer) return;
    const { from, to } = waitingToBegin(now);
    change(live, workspaceId, { seen: now.seen, email: from.email, step: { step: 'stop', by: COMMAND, reason: answer, to, from } });
    refuse(`${answer} That is an objection. The 2 days have not begun, and nobody's access has changed. Ask them before you run start again.`);
  };
  heed(facts);
  const why = obstacle(facts);
  if (why) refuse(`${why} Nothing was changed.`);
  const [owner] = facts.owners, others = facts.members.filter(member => member !== owner);
  const line = async (question, wanted) => { const answer = clean(await ask(question)); return answer && answer.length <= 200 ? answer : refuse(`${wanted} Nothing was changed.`); };
  const address = async question => { const answer = clean(await ask(question)).toLowerCase(); return EMAIL.test(answer) && answer.length <= 254 ? answer : refuse('That is not an email address. Nothing was changed.'); };
  const to = await address('The new email address: ');
  if (facts.members.some(member => member.email === to)) refuse('That address is already in the workspace. Ask the person for another one. Nothing was changed.');
  const waiting = facts.invitations.find(invitation => invitation.email === to);
  if (waiting) refuse(`An invitation as ${waiting.role} is already waiting for ${to}, until ${moment(waiting.until)}. Start after that, or with another address. Nothing was changed.`);
  const by = await line('Who decided it after the video call: ', 'Name the person who decided.');
  const reason = await line('Why, in one sentence: ', 'Say why.');
  const task = await line('The task with the approval: ', 'Name the task.');
  const contact = await address('The address for objections: ');
  const recipients = [owner, ...others];
  const unable = [contact, to, ...recipients.map(member => member.email)].filter(email => !mail.accepts(email));
  if (unable.length) refuse(`customer-runtime.json lists the only addresses this server writes to, and ${unable.join(', ')} is not among them. Nothing was changed.`);
  const text = () => noticeText({ name: facts.name.slice(0, 80), from: owner.email, to, contact, origin: mail.origin, until: clock(live) + WAIT_HOURS * HOUR });
  say([`This message goes to ${recipients.map(member => member.email).join(', ')}, and a copy to ${contact} first:`, '', text(), '',
    `${owner.email} is ${signInOf(facts, owner.person)}. Nothing is sent to ${to}. Nobody's access changes now.`].join('\n'));
  if (clean(await ask("Type the workspace's name to send it: ")) !== facts.name) refuse('That is something else. Nothing was changed.');
  const send = email => mail.deliver({ from: mail.from, to: email, replyTo: contact, subject: 'Your Notice workspace may get a new owner', text: text() });
  // The copy shows that mail works, so a refusal that follows is about the one address.
  try { await send(contact); } catch { refuse('The mail service did not accept the copy. Nobody was told, and nothing was changed.'); }
  // Recorded before the first member hears of it, so that a sign-in counts from there, also when this start breaks off.
  const about = { by, reason, task, contact, to, from: { person: owner.person, email: owner.email }, signedInBefore: facts.signIns[owner.person]?.last ?? null };
  change(live, workspaceId, { seen: facts.seen, email: owner.email, step: { step: 'send', ...about } });
  const refused = [];
  for (const member of recipients) try { await send(member.email); } catch { refused.push(member); }
  if (refused.length) {
    say(`The mail service did not accept the message to ${refused.map(member => member.email).join(', ')}.${refused.length === recipients.length ? ` ${untold(contact)}` : ''}`);
    if (clean(await ask('Type "without them" to begin the 2 days anyway: ')).toLowerCase() !== 'without them') refuse(`The 2 days have not begun. Run start again; everyone gets the message again. If ${owner.email} signs in before that, it counts as an objection.`);
  }
  const now = read(live, workspaceId);
  heed(now);
  if (obstacle(now) || JSON.stringify([now.name, now.members]) !== JSON.stringify([facts.name, facts.members])) refuse('The workspace changed while the messages went out. The 2 days have not begun. Run start again; everyone gets the message again.');
  change(live, workspaceId, { seen: now.seen, email: owner.email, step: { step: 'start', ...about, people: recipients.map(member => ({ person: member.person, role: member.role, told: !refused.includes(member) })) } });
  const begun = runningHandover(read(live, workspaceId).steps);
  say([`The 2 days have begun. finish works from ${moment(begun.opens)} until ${moment(begun.closes)}.`, `Write this on task ${task}: messages sent ${moment(begun.at)}. Any objection: run stop at once.`].join('\n'));
  return { handover: begun, refused };
}

/** Takes a person out of the workspace, signs them out and ends the access of the agents they allowed.
 * Their sign-ins stay on record, ended and without token, network address and browser, as signing out leaves
 * them (packages/postgres/src/email-code.mts): one can be an objection to a handover of another workspace. */
const removal = (workspaceId, { person, email }, when = 'true') => [
  `DELETE FROM noticeos_identity.auth_member WHERE organization_id = '${workspaceId}' AND user_id = ${literal(person)};`,
  // A code is stored under a name that ends in the address, a waiting sign-in with the person's id in its value.
  `DELETE FROM noticeos_identity.auth_verification WHERE right(lower(identifier), length(${literal(email)}) + 12) = 'sign-in-otp-' || ${literal(email)} AND ${when};`,
  `UPDATE noticeos_identity.auth_session SET expires_at = least(expires_at, now()), token = gen_random_uuid()::text, ip_address = NULL, user_agent = NULL,
    active_organization_id = NULL, updated_at = now() WHERE user_id = ${literal(person)} AND ${when};`,
  ...endAgentAccess(literal(person)).map(statement => `${statement} AND ${when};`),
];

/** Ends a running handover and answers what that ended and who is in the
 * workspace now. Everything the new address got or gave through it goes. */
function end(live, workspaceId, facts, handover, { by, reason }) {
  const { from, to, invitation } = handover, joined = facts.members.find(member => member.email === to);
  // Only the old owner can have made the new address an owner. If they then left, the workspace keeps its last owner.
  const stays = joined?.role === 'owner' && facts.owners.length === 1;
  change(live, workspaceId, { seen: facts.seen, email: from.email, step: { step: 'stop', by, reason, to, from }, statements: [
    ...(invitation ? [`UPDATE noticeos_identity.auth_invitation SET status = 'canceled' WHERE id = ${literal(invitation)} AND status = 'pending';`,
      `DELETE FROM noticeos_identity.auth_verification WHERE starts_with(identifier, 'invitation:${invitation}:');`] : []),
    ...(joined && !stays ? [`UPDATE noticeos_identity.auth_invitation SET status = 'canceled' WHERE organization_id = '${workspaceId}' AND inviter_id = ${literal(joined.person)} AND status = 'pending';`,
      // A person with another workspace here stays signed in to that one.
      ...removal(workspaceId, joined, `NOT EXISTS (SELECT FROM noticeos_identity.auth_member WHERE user_id = ${literal(joined.person)})`)] : [])] });
  const { changed, sentences } = look(live, workspaceId, handover);
  return ['The handover is over.', !joined ? `${to} had not joined.` : stays ? `${to} stays, because the workspace would have no owner without them.` : `${to} was ${joined.role} and is out, with the agents they allowed.`,
    ...sentences, changed.length ? `Not as before the handover: ${changed.join(', ')}. Look at the people in the workspace now.` : 'Everybody in it has the role they had before.'].join(' ');
}

/** Ends a handover whose last day has passed. */
function runOut(live, workspaceId, facts, handover) {
  refuse(`The last day to finish was ${moment(handover.closes)}. ${end(live, workspaceId, facts, handover, { by: COMMAND, reason: 'Nobody finished it in time.' })} To try again, run start. Everyone gets a new message.`);
}

function expireCurrent(live, workspaceId, handover) {
  const latest = read(live, workspaceId);
  if (runningHandover(latest.steps)?.at !== handover.at) refuse('The handover changed. Run check again.');
  runOut(live, workspaceId, latest, handover);
}

async function stop({ live, workspaceId, ask, say }) {
  const facts = read(live, workspaceId), handover = runningHandover(facts.steps);
  if (!handover) refuse('No handover is running. Nothing was changed.');
  const line = async (question, wanted) => { const answer = clean(await ask(question)); return answer && answer.length <= 200 ? answer : refuse(`${wanted} The handover is still running.`); };
  const by = await line('Who ends it: ', 'Name the person who ends it.');
  const reason = await line('Who objected, and why: ', 'Say who objected.');
  say(`${end(live, workspaceId, facts, handover, { by, reason })} Write this on task ${handover.task}: ${reason}`);
}

async function finish({ live, workspaceId, mail, ask, say, waitMinutes = 15, pause = 5000 }) {
  let facts = read(live, workspaceId);
  const handover = runningHandover(facts.steps);
  if (!handover) refuse('No handover is running. Begin with start.');
  const { from, to, by, reason, task, contact } = handover, now = clock(live);
  if (now < handover.opens) refuse(`The 2 days are not over. finish works from ${moment(handover.opens)}. Nothing was changed.`);
  if (now >= handover.closes) runOut(live, workspaceId, facts, handover);
  const objection = what => refuse(`${what} ${end(live, workspaceId, facts, handover, { by: COMMAND, reason: what })}`);
  /** The new address as a member, once it has joined. A sign of the old owner ends the handover. */
  const joined = () => {
    // Somebody may run stop, or a second finish, while this one waits.
    if (runningHandover(facts.steps)?.at !== handover.at) {
      const last = facts.steps.slice(facts.steps.findIndex(step => step.at === handover.at)).find(({ step }) => step === 'stop' || step === 'finish');
      refuse(last.step === 'finish' ? `Another finish completed this handover on ${moment(last.at)}. This one changed nothing more.`
        : `The handover was ended on ${moment(last.at)} by ${last.by}, while this command was running. It changed nothing more. The reason given: ${last.reason}`);
    }
    if (facts.status !== 'active') refuse(`The workspace is ${facts.status}. Nothing was changed, and the handover is still running.`);
    const sign = objects(facts, handover), member = facts.members.find(({ email }) => email === to), used = facts.spent.includes(handover.invitation);
    if (sign) objection(sign);
    if (used && !member) objection(`${from.email} took back the invitation or removed ${to}. So they can read their email.`);
    if (facts.owners.length !== 1 || facts.owners[0].person !== from.person || (member && !used)) refuse('The people in the workspace have changed since start. Nothing was changed. Run check, then stop.');
    return member;
  };
  let member = joined();
  const others = facts.invitations.filter(invitation => invitation.email !== to);
  say([...standing(live, facts, handover), ...(others.length ? [`${waitingLine(others)} Ask ${to} afterwards whether they should stay.`] : []),
    `Before you go on, look for an objection in the mailbox ${contact}, and for a message that came back in the mail service's list.`].join('\n'));
  if (clean(await ask(`Go on only when nobody objected. Type the workspace's name to hand it to ${to}: `)) !== facts.name) refuse('That is something else. Nothing was changed.');
  if (clock(live) >= handover.closes) expireCurrent(live, workspaceId, handover);
  if (!member) {
    // A repeated finish sends the same link again. It works only while this command waits, so nobody joins unseen.
    handover.invitation ??= randomUUID();
    change(live, workspaceId, { seen: facts.seen, email: from.email, deadline: handover, step: { step: 'invite', by, reason, to, invitation: handover.invitation }, statements: [
      `INSERT INTO noticeos_identity.auth_invitation (id, organization_id, email, role, status, expires_at, inviter_id)
        VALUES (${literal(handover.invitation)}, '${workspaceId}', ${literal(to)}, 'viewer', 'pending', least(now() + interval '${waitMinutes + 5} minutes', ${literal(new Date(handover.closes).toISOString())}::timestamptz), ${literal(from.person)})
        ON CONFLICT (id) DO UPDATE SET expires_at = excluded.expires_at;`] });
    if (clock(live) >= handover.closes) expireCurrent(live, workspaceId, handover);
    try {
      await mail.deliver({ from: mail.from, to, subject: 'Join your Notice workspace', text: `Join your workspace: ${emailEnrollmentUrl(mail.origin, { kind: 'invitation', id: handover.invitation })}` });
    } catch { refuse('The mail service did not accept the invitation. Nobody has new access. Run finish again.'); }
    say(`Sent the invitation to ${to}. Waiting up to ${waitMinutes} minutes for them to join with the code from their email. The link works only while this command waits.`);
    const until = Date.now() + waitMinutes * 60_000;
    for (facts = read(live, workspaceId); !(member = joined()); facts = read(live, workspaceId)) {
      const remaining = handover.closes - clock(live);
      if (remaining <= 0) runOut(live, workspaceId, facts, handover);
      if (Date.now() >= until) {
        change(live, workspaceId, { seen: facts.seen, email: from.email, step: { step: 'close', by: COMMAND, reason, to }, statements: [
          `UPDATE noticeos_identity.auth_invitation SET expires_at = now() WHERE id = ${literal(handover.invitation)} AND status = 'pending';`] });
        say(`${to} has not joined, and the link has stopped working. ${from.email} is still the owner. Run finish again when they have their mailbox open, until ${moment(handover.closes)}. It sends the same link.`);
        return { joined: false };
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(remaining, pause)));
    }
  }
  change(live, workspaceId, { seen: facts.seen, email: from.email, deadline: handover, step: { step: 'finish', by, reason, task, to, from }, statements: [
    `UPDATE noticeos_identity.auth_member SET role = 'owner' WHERE id = ${literal(member.id)};`, ...removal(workspaceId, from)] });
  say([`${look(live, workspaceId, handover).sentences.join(' ')} ${from.email} is out of the workspace and signed out everywhere, and the agents they allowed have no access.`,
    `Ask ${to} to reload the page. Write this on task ${task}: handed over ${moment(clock(live))}.`].join('\n'));
  return { joined: true };
}

const ACTIONS = { check, start, stop, finish };

export async function handOver(action, options) {
  if (!Object.hasOwn(ACTIONS, action)) refuse('Use check, start, stop or finish.');
  if (!UUID.test(options.workspaceId)) refuse('Name the workspace by its id.');
  return ACTIONS[action]({ say: console.log, ...options });
}

export async function main(argv = process.argv.slice(2)) {
  const { positionals: [action, workspaceId], values } = parseArgs({ args: argv, allowPositionals: true, options: {
    live: { type: 'string' }, settings: { type: 'string' }, mailbox: { type: 'string' }, address: { type: 'string' } } });
  if (!workspaceId) refuse('Name the workspace by its id.');
  const tools = findPsql() ?? refuse('This needs the app image, which has the Postgres client.');
  const input = readline.createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  try {
    await handOver(action, { workspaceId, live: restoreSession(tools, { host: values.live, database: 'noticeos' }),
      mail: handoverMail(values.settings, values.mailbox, { address: values.address }),
      async ask(question) { process.stdout.write(question); const { value = '' } = await lines.next(); return value; } });
  } finally { input.close(); }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof HandoverRefused ? error.message : `The command stopped: ${error.message}\nRun check to see where the handover is.`);
    process.exitCode = 1;
  });
}
