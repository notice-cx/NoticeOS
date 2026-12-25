// Hands one customer's workspace from its only owner, whose mailbox is lost, to
// a new address, after the server's owner decided it in a video call.
// deploy/cloud/hand-over-owner.sh starts it with the database and settings it
// needs; deploy/cloud/lost-mailbox.md is the operator's guide.
//
// `start` writes to the old address and every member. `finish` works two days
// later at the earliest. It invites the new address, which becomes an owner
// only through its own emailed code, and then removes the old owner. An open
// sign-in of the old owner ends the handover, and so does `stop`.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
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
const INVITATION_HOURS = 48;
const HOUR = 3_600_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z0-9-]+$/u;

const literal = value => `'${String(value).replaceAll("'", "''")}'`;
const clean = text => String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, ' ').trim();
const moment = at => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** Everything a decision rests on, as one text, so that a change made in the meantime is noticed. */
const factsOf = workspaceId => `SELECT jsonb_build_object('name', w.display_name, 'status', w.status,
    'members', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'person', u.id, 'email', lower(u.email), 'role', m.role,
        'signedInUntil', CASE WHEN m.role = 'owner' THEN (SELECT max(s.expires_at) FROM noticeos_identity.auth_session s WHERE s.user_id = u.id AND s.expires_at > now()) END)
        ORDER BY m.created_at, m.id), '[]') FROM noticeos_identity.auth_member m JOIN noticeos_identity.auth_user u ON u.id = m.user_id WHERE m.organization_id = w.workspace_id),
    'invitations', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'email', lower(i.email), 'role', i.role) ORDER BY i.created_at, i.id), '[]')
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
  if (from < 0 || ['finish', 'stop'].includes(steps.at(-1).step)) return null;
  return { ...steps[from], opens: new Date(steps[from].at).getTime() + WAIT_HOURS * HOUR, invitation: steps.slice(from).findLast(step => step.step === 'invite')?.invitation };
}

/** Why a handover cannot begin, or null. */
function obstacle({ status, owners, invitations }) {
  if (status !== 'active') return `The workspace is ${status}, so nobody can sign in to it.`;
  if (owners.length !== 1) return owners.length ? `It has ${owners.length} owners. Another owner can invite the new address under Settings, Members.` : 'It has no owner.';
  const [owner] = owners;
  if (owner.signedInUntil) return `${owner.email} is still signed in somewhere, until ${moment(owner.signedInUntil)} at the latest. In that browser they can invite their new address as an owner themselves.`;
  const pending = invitations.filter(invitation => invitation.role === 'owner');
  return pending.length ? `An invitation as an owner is waiting for ${pending.map(invitation => invitation.email).join(', ')}.` : null;
}

/** One transaction, refused when anything the decision rests on has changed.
 * Its locks are taken in the order sign-in and membership changes take them. */
function change(live, workspaceId, { seen, email, statements = [], step: { by, reason, ...step } }) {
  try {
    live.run(['BEGIN;', "SET LOCAL lock_timeout = '15s';",
      `DO $$ BEGIN PERFORM pg_advisory_xact_lock(hashtextextended(convert_from(decode('${Buffer.from(email).toString('hex')}', 'hex'), 'UTF8'), 7349));
  PERFORM FROM noticeos_identity.auth_organization WHERE id = '${workspaceId}' FOR UPDATE;
  PERFORM FROM noticeos.workspaces WHERE workspace_id = '${workspaceId}' FOR UPDATE;
  IF (SELECT md5(facts) FROM (${factsOf(workspaceId)}) f) IS DISTINCT FROM '${seen}' THEN RAISE EXCEPTION 'handover facts changed'; END IF; END $$;`,
      ...statements,
      `INSERT INTO noticeos.config_changes (workspace_id, document_key, ops, reason, actor, version_before, version_after, changed_at)
        SELECT '${workspaceId}', '${HANDOVER_RECORD}', ${literal(JSON.stringify([step]))}::jsonb, ${literal(reason)}, ${literal(by)}, n, n + 1, clock_timestamp()
          FROM (SELECT coalesce(max(version_after), 0) AS n FROM noticeos.config_changes WHERE workspace_id = '${workspaceId}' AND document_key = '${HANDOVER_RECORD}') last;`,
      'COMMIT;'].join('\n'));
  } catch (error) {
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

If this is wrong, write to ${contact} within 2 days, by ${moment(until)}. One objection ends the handover. If you are ${from}, please also sign in at ${origin}/sign-in and stay signed in.

If nobody objects, ${to} can become the owner after that. ${from} is then removed from the workspace and signed out, and the agents they allowed lose their access. The products, reports and settings stay as they are.`;

function stepLine(step) {
  const what = { start: `Began: ${step.from?.email} to ${step.to}. Task ${step.task}.`, invite: `Invited ${step.to}.`,
    finish: `Done: ${step.to} is the owner, ${step.from?.email} was removed.`, stop: 'Ended without a handover.' }[step.step];
  return `  ${moment(step.at)}. ${what} By ${step.by}. ${step.reason}`;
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
  const why = mail.demo === workspaceId ? 'This is the public demo.' : obstacle(facts);
  say(['Nothing was changed.', `Workspace: ${facts.name} (${facts.status}).`,
    `Products: ${has.products ? clean(has.products) : 'none'}. Connections: ${has.connections ?? 'none'}.`,
    ...facts.members.map(member => `  ${member.email}, ${member.role}${member.role !== 'owner' ? '' : member.signedInUntil ? `, signed in until ${moment(member.signedInUntil)} at the latest` : ', signed out everywhere'}`),
    ...(facts.invitations.length ? [`Waiting invitations: ${facts.invitations.map(invitation => `${invitation.email} (${invitation.role})`).join(', ')}.`] : []),
    `Agents the owner allowed: ${others.agents}. Their other workspaces: ${others.workspaces ? clean(others.workspaces) : 'none'}.`,
    `Mail is sent from ${mail.from}.${unable.length ? ` It cannot be sent to ${unable.join(', ')}, because customer-runtime.json lists other recipients.` : ''}`,
    ...(facts.steps.length ? ['Handovers so far:', ...facts.steps.map(stepLine)] : []),
    handover ? `A handover to ${handover.to} is running. finish works from ${moment(handover.opens)}.` : why ? `start would refuse: ${why}` : 'start is possible.'].join('\n'));
  return { facts, handover, obstacle: why };
}

async function start({ live, workspaceId, mail, ask, say }) {
  const facts = read(live, workspaceId), handover = runningHandover(facts.steps);
  if (mail.demo === workspaceId) refuse('This is the public demo. Nothing was changed.');
  if (handover) refuse(`A handover to ${handover.to} is already running. Use finish from ${moment(handover.opens)}, or stop.`);
  const why = obstacle(facts);
  if (why) refuse(`${why} Nothing was changed.`);
  const [owner] = facts.owners, others = facts.members.filter(member => member !== owner);
  const line = async (question, wanted) => { const answer = clean(await ask(question)); return answer && answer.length <= 200 ? answer : refuse(`${wanted} Nothing was changed.`); };
  const address = async question => { const answer = clean(await ask(question)).toLowerCase(); return EMAIL.test(answer) && answer.length <= 254 ? answer : refuse('That is not an email address. Nothing was changed.'); };
  const to = await address('The new email address: ');
  if (facts.members.some(member => member.email === to)) refuse('That address is already in the workspace. Ask the person for another one. Nothing was changed.');
  const by = await line('Who decided it after the video call: ', 'Name the person who decided.');
  const reason = await line('Why, in one sentence: ', 'Say why.');
  const task = await line('The task with the approval: ', 'Name the task.');
  const contact = await address('The address for objections: ');
  const recipients = [owner, ...others];
  const unable = [contact, to, ...recipients.map(member => member.email)].filter(email => !mail.accepts(email));
  if (unable.length) refuse(`customer-runtime.json lists the only addresses this server writes to, and ${unable.join(', ')} is not among them. Nothing was changed.`);
  const text = () => noticeText({ name: facts.name.slice(0, 80), from: owner.email, to, contact, origin: mail.origin, until: clock(live) + WAIT_HOURS * HOUR });
  say([`This message goes to ${recipients.map(member => member.email).join(', ')}, and a copy to ${contact} first:`, '', text(), '',
    `Nothing is sent to ${to}. Nobody's access changes now.`].join('\n'));
  if (clean(await ask("Type the workspace's name to send it: ")) !== facts.name) refuse('That is something else. Nothing was changed.');
  const send = email => mail.deliver({ from: mail.from, to: email, subject: 'Your Notice workspace may get a new owner', text: text() });
  // The copy shows that mail works, so a refusal that follows is about the one address.
  try { await send(contact); } catch { refuse('The mail service did not accept the copy. Nobody was told, and nothing was changed.'); }
  const refused = [];
  for (const member of recipients) try { await send(member.email); } catch { refused.push(member); }
  if (refused.length) {
    say(`The mail service did not accept the message to ${refused.map(member => member.email).join(', ')}.`);
    if (clean(await ask('Type "without them" to begin the 2 days anyway: ')).toLowerCase() !== 'without them') refuse('The 2 days have not begun. Run start again; everyone gets the message again.');
  }
  change(live, workspaceId, { seen: facts.seen, email: owner.email, step: { step: 'start', by, reason, task, contact, to, from: { person: owner.person, email: owner.email },
    told: recipients.filter(member => !refused.includes(member)).map(member => member.person), refused: refused.map(member => member.person) } });
  const begun = runningHandover(read(live, workspaceId).steps);
  say([`The 2 days have begun. finish works from ${moment(begun.opens)}.`, `Write this on task ${task}: messages sent ${moment(begun.at)}. Any objection: run stop at once.`].join('\n'));
  return { handover: begun, refused };
}

/** Ends a running handover. The new address loses what the handover gave it. */
function end(live, workspaceId, facts, handover, { by, reason }) {
  const joined = facts.owners.find(member => member.email === handover.to);
  change(live, workspaceId, { seen: facts.seen, email: handover.from.email, step: { step: 'stop', by, reason, to: handover.to, from: handover.from }, statements: [
    ...(handover.invitation ? [`UPDATE noticeos_identity.auth_invitation SET status = 'canceled' WHERE id = ${literal(handover.invitation)} AND status = 'pending';`] : []),
    ...(joined ? [`DELETE FROM noticeos_identity.auth_member WHERE id = ${literal(joined.id)};`] : [])] });
}

async function stop({ live, workspaceId, ask, say }) {
  const facts = read(live, workspaceId), handover = runningHandover(facts.steps);
  if (!handover) refuse('No handover is running. Nothing was changed.');
  if (!facts.owners.some(member => member.person === handover.from.person)) refuse(`${handover.from.email} is no longer an owner, so the handover cannot be undone here. Run finish to complete the record.`);
  const reason = clean(await ask('Who objected, and why: '));
  if (!reason || reason.length > 200) refuse('Say who objected. The handover is still running.');
  end(live, workspaceId, facts, handover, { by: handover.by, reason });
  say(`The handover is over. ${handover.from.email} is still the only owner, and ${handover.to} has no access through it. Write this on task ${handover.task}: ${reason}`);
}

/** Removes the old owner, signs them out and ends the access of the agents they allowed. */
const removal = (workspaceId, { person, email }) => [
  `DELETE FROM noticeos_identity.auth_member WHERE organization_id = '${workspaceId}' AND user_id = ${literal(person)};`,
  // A code is stored under a name that ends in the address, a waiting sign-in with the person's id in its value.
  `DELETE FROM noticeos_identity.auth_verification WHERE right(lower(identifier), length(${literal(email)}) + 12) = 'sign-in-otp-' || ${literal(email)} OR strpos(value, ${literal(person)}) > 0;`,
  ...['auth_session', 'auth_oauth_access_token', 'auth_oauth_refresh_token', 'auth_oauth_consent'].map(table => `DELETE FROM noticeos_identity.${table} WHERE user_id = ${literal(person)};`),
];

async function finish({ live, workspaceId, mail, ask, say, waitMinutes = 15, pause = 5000 }) {
  let facts = read(live, workspaceId);
  const handover = runningHandover(facts.steps);
  if (!handover) refuse('No handover is running. Begin with start.');
  const { from, to, by, reason, task } = handover;
  if (clock(live) < handover.opens) refuse(`The 2 days are not over. finish works from ${moment(handover.opens)}. Nothing was changed.`);
  const objection = what => {
    end(live, workspaceId, facts, handover, { by, reason: what });
    refuse(`${what} So they can read their email. The handover is over, and they are still the owner.`);
  };
  /** Whether the new address is an owner by now. A sign of the old owner ends the handover. */
  const joined = () => {
    if (facts.status !== 'active') refuse(`The workspace is ${facts.status}. Nothing was changed, and the handover is still running.`);
    const old = facts.owners.find(member => member.person === from.person), now = facts.owners.some(member => member.email === to);
    if (old?.signedInUntil) objection(`${from.email} signed in.`);
    if (old && !now && facts.spent.includes(handover.invitation)) objection(`${from.email} took back the invitation or removed ${to}.`);
    if ((!old && !now) || facts.owners.some(member => member.person !== from.person && member.email !== to)
      || (!now && facts.members.some(member => member.email === to))) refuse('The people in the workspace have changed since start. Nothing was changed. Run check, then stop.');
    return now;
  };
  const already = joined();
  if (clean(await ask(`Go on only when nobody objected. Type the workspace's name to hand it to ${to}: `)) !== facts.name) refuse('That is something else. Nothing was changed.');
  if (!already) {
    // A repeated finish sends the same link again and gives it the full time.
    handover.invitation ??= randomUUID();
    change(live, workspaceId, { seen: facts.seen, email: from.email, step: { step: 'invite', by, reason, to, invitation: handover.invitation }, statements: [
      `INSERT INTO noticeos_identity.auth_invitation (id, organization_id, email, role, status, expires_at, inviter_id)
        VALUES (${literal(handover.invitation)}, '${workspaceId}', ${literal(to)}, 'owner', 'pending', now() + interval '${INVITATION_HOURS} hours', ${literal(from.person)})
        ON CONFLICT (id) DO UPDATE SET expires_at = excluded.expires_at;`] });
    try {
      await mail.deliver({ from: mail.from, to, subject: 'Join your Notice workspace', text: `Join your workspace: ${emailEnrollmentUrl(mail.origin, { kind: 'invitation', id: handover.invitation })}` });
    } catch { refuse('The invitation is saved, but the mail service did not accept the message. Run finish again.'); }
    say(`Sent the invitation to ${to}. Waiting up to ${waitMinutes} minutes for them to join with the code from their email.`);
    const until = Date.now() + waitMinutes * 60_000;
    for (facts = read(live, workspaceId); !joined(); facts = read(live, workspaceId)) {
      if (Date.now() >= until) {
        say(`${to} has not joined yet, and ${from.email} is still the owner. The link works for ${INVITATION_HOURS} hours. Run finish again; it sends the same link.`);
        return { joined: false };
      }
      await new Promise(resolve => setTimeout(resolve, pause));
    }
  }
  change(live, workspaceId, { seen: facts.seen, email: from.email, step: { step: 'finish', by, reason, task, to, from }, statements: removal(workspaceId, from) });
  say([`${to} is the only owner now. ${from.email} is out of the workspace and signed out everywhere, and the agents they allowed have no access.`,
    `Write this on task ${task}: handed over ${moment(clock(live))}.`].join('\n'));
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
