import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { handoverMail, handOver, HANDOVER_RECORD } from './owner-handover.mjs';
import { findPostgres } from './postgres-dev.mjs';
import { applyMigrations } from './postgres-migrate.mjs';
import { openOnLoopbackPort } from './postgres-test-cluster.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { restoreSession } from './workspace-database.mjs';

const ORIGIN = 'https://notice.example';

test('a workspace changes hands only after two quiet days, and only through the new address’s own code', { timeout: 240_000 }, async t => {
  const root = testFixtureRoot('n-owner-handover-'), tools = findPostgres();
  let cluster;
  try {
    cluster = await skipWithoutPostgres(t, () => openOnLoopbackPort(path.join(root, 'live'), tools));
    if (!cluster) return;
    applyMigrations(cluster);
    const live = restoreSession(tools, { host: cluster.socketDir, port: cluster.loopbackPort, database: 'noticeos_dev' });
    const person = (id, email) => `INSERT INTO noticeos_identity.auth_user (id,name,email,email_verified) VALUES ('${id}','','${email}',true);`;
    const member = (workspace, id, role) => `INSERT INTO noticeos_identity.auth_member (organization_id,user_id,role,created_at) VALUES ('${workspace}','${id}','${role}',now());`;
    const signIn = (id, ends = "now() + interval '7 days'") => live.run(`INSERT INTO noticeos_identity.auth_session (user_id,token,expires_at,updated_at) VALUES ('${id}','${randomUUID()}',${ends},now());`);
    const agent = id => { const client = `agent-${randomUUID()}`; return `INSERT INTO noticeos_identity.auth_oauth_client (client_id,name,redirect_uris) VALUES ('${client}','Agent','[]');
      INSERT INTO noticeos_identity.auth_oauth_consent (client_id,user_id,scopes,created_at,updated_at) VALUES ('${client}','${id}','[]',now(),now());
      INSERT INTO noticeos_identity.auth_oauth_refresh_token (token,client_id,user_id,expires_at,created_at,scopes) VALUES ('${randomUUID()}','${client}','${id}',now() + interval '1 day',now(),'[]');`; };
    /** A customer with a signed-out owner, an operator and a viewer; the owner is also a viewer of the shared workspace. */
    const shared = randomUUID();
    live.run(`INSERT INTO noticeos.workspaces (workspace_id,slug,display_name,status) VALUES ('${shared}','shared','Shared','active');
      INSERT INTO noticeos_identity.auth_organization (id,name,slug,created_at) VALUES ('${shared}','Shared','shared',now());`);
    const customer = slug => {
      const who = { id: randomUUID(), name: `${slug}'s $$ "shop" \\ & Co`, owner: randomUUID(), helper: randomUUID(), reader: randomUUID(),
        email: `Owner@${slug}.example`, old: `owner@${slug}.example`, to: `new@${slug}.example`, fresh: randomUUID() };
      live.run(`INSERT INTO noticeos.workspaces (workspace_id,slug,display_name,status) VALUES ('${who.id}','${slug}','${who.name.replaceAll("'", "''")}','active');
        INSERT INTO noticeos_identity.auth_organization (id,name,slug,created_at) VALUES ('${who.id}','${slug}','${slug}',now());
        ${person(who.owner, who.email)}${person(who.helper, `helper@${slug}.example`)}${person(who.reader, `reader@${slug}.example`)}
        ${member(who.id, who.owner, 'owner')}${member(who.id, who.helper, 'operator')}${member(who.id, who.reader, 'viewer')}${member(shared, who.owner, 'viewer')}
        ${agent(who.owner)}${agent(who.helper)}
        INSERT INTO noticeos_identity.auth_verification (identifier,value,expires_at) VALUES ('sign-in:sign-in-otp-${who.old}','hash',now()),('sign-in:sign-in-otp-helper@${slug}.example','hash',now());`);
      signIn(who.helper);
      return who;
    };
    const sent = [], said = [];
    const mail = { origin: ORIGIN, from: 'notice@notice.example', accepts: () => true, demo: shared, deliver: async message => { sent.push(message); } };
    const answers = (...lines) => async () => lines.shift() ?? '';
    const run = (action, who, ask = () => assert.fail('nothing is asked'), options = {}) =>
      handOver(action, { live, workspaceId: who.id, mail, ask, say: line => said.push(line), waitMinutes: 0, pause: 10, ...options });
    const start = (who, options) => run('start', who, answers(who.to.toUpperCase(), 'Ada', 'The mailbox closed.', 'ab-1', 'objections@notice.example', who.name, 'without them'), options);
    const later = (who, hours = 48) => live.run(`UPDATE noticeos.config_changes SET changed_at = changed_at - interval '${hours} hours' WHERE workspace_id='${who.id}' AND document_key='${HANDOVER_RECORD}';`);
    const finish = (who, options) => run('finish', who, answers(who.name), options);
    const roles = who => live.sql(`SELECT u.email, m.role FROM noticeos_identity.auth_member m JOIN noticeos_identity.auth_user u ON u.id=m.user_id WHERE m.organization_id='${who.id}' ORDER BY m.created_at`).map(row => `${row.email} ${row.role}`);
    const steps = who => live.sql(`SELECT ops->0->>'step' AS step, reason, actor, version_after AS version FROM noticeos.config_changes WHERE workspace_id='${who.id}' AND document_key='${HANDOVER_RECORD}' ORDER BY version_after`);
    const invitation = who => live.sql(`SELECT id, email, role, status, expires_at > now() + interval '47 hours' AS fresh FROM noticeos_identity.auth_invitation WHERE organization_id='${who.id}'`);
    /** What the app does when the invited person enters their emailed code. */
    const join = who => live.run(`${person(who.fresh, who.to)}${member(who.id, who.fresh, 'owner')}
      UPDATE noticeos_identity.auth_invitation SET status='accepted' WHERE organization_id='${who.id}' AND email='${who.to}';`);
    const dump = () => execFileSync(path.join(path.dirname(tools.psql), 'pg_dump'), [...live.arguments, '--no-password', '--data-only', '--inserts', '--restrict-key=fixture'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

    await t.test('check changes nothing and names what start would refuse', async () => {
      const north = customer('check');
      live.run(`INSERT INTO noticeos.assets (workspace_id,asset_id,display_name,status,is_os,sense_only,created_at,updated_at) VALUES ('${north.id}','shop','Shop','live',false,false,now(),now())`);
      const before = dump();
      assert.equal((await run('check', north)).obstacle, null);
      assert.match(said.at(-1), /^Nothing was changed\.[\s\S]*Products: Shop\. Connections: none\.[\s\S]*owner@check\.example, owner, signed out everywhere[\s\S]*Agents the owner allowed: 1\. Their other workspaces: Shared \(viewer\)\.[\s\S]*start is possible\.$/u);
      assert.equal((await run('check', { id: shared })).obstacle, 'This is the public demo.');
      assert.equal(dump(), before);
      assert.deepEqual(sent, []);
      await assert.rejects(run('check', { id: randomUUID() }), /no workspace with that id/u);
      await assert.rejects(run('check', { id: "x' OR true --" }), /Name the workspace by its id/u);
    });

    await t.test('start refuses every case the customer can solve alone', async () => {
      const cases = {
        signed: [who => signIn(who.owner), /still signed in somewhere, until 20/u],
        two: [who => live.run(`UPDATE noticeos_identity.auth_member SET role='owner' WHERE organization_id='${who.id}' AND user_id='${who.helper}'`), /It has 2 owners/u],
        invited: [who => live.run(`INSERT INTO noticeos_identity.auth_invitation (organization_id,email,role,status,expires_at,inviter_id) VALUES ('${who.id}','x@y.example','owner','pending',now() + interval '1 day','${who.owner}')`), /invitation as an owner is waiting for x@y\.example/u],
        closed: [who => live.run(`UPDATE noticeos.workspaces SET status='suspended' WHERE workspace_id='${who.id}'`), /The workspace is suspended/u],
      };
      for (const [slug, [arrange, expected]] of Object.entries(cases)) {
        const who = customer(slug);
        arrange(who);
        await assert.rejects(run('start', who), expected);
        assert.deepEqual(steps(who), []);
      }
      const who = customer('answers');
      signIn(who.owner, "now() - interval '1 minute'");
      for (const [lines, expected] of [[['not an address'], /not an email address/u], [[`helper@answers.example`], /already in the workspace/u], [[who.to, ''], /Name the person who decided/u],
        [[who.to, 'Ada', 'Why', 'ab-1', 'objections@notice.example', 'another name'], /something else/u]]) await assert.rejects(run('start', who, answers(...lines)), expected);
      await assert.rejects(start(who, { mail: { ...mail, accepts: email => email !== who.to } }), /new@answers\.example is not among them/u);
      await assert.rejects(finish(who), /No handover is running/u);
      await assert.rejects(run('stop', who), /No handover is running/u);
      assert.deepEqual([steps(who), sent], [[], []]);
    });

    await t.test('two days, one invitation, and then the old owner has nothing left', async () => {
      const who = customer('north'), other = customer('other');
      await start(who);
      assert.deepEqual(sent.map(message => message.to), ['objections@notice.example', who.old, 'helper@north.example', 'reader@north.example']);
      for (const { subject, text, from } of sent.splice(0)) {
        assert.equal(from, mail.from);
        assert.ok(subject.length <= 128 && Buffer.byteLength(text) <= 2048);
        for (const part of [who.name, who.old, who.to, 'objections@notice.example', `${ORIGIN}/sign-in`, 'within 2 days, by 20']) assert.ok(text.includes(part), part);
      }
      assert.deepEqual(roles(who), [`${who.email} owner`, 'helper@north.example operator', 'reader@north.example viewer']);
      await assert.rejects(start(who), /already running/u);
      later(who, 47);
      await assert.rejects(finish(who), /The 2 days are not over/u);
      assert.deepEqual([sent, invitation(who)], [[], []]);
      later(who, 1);
      await assert.rejects(run('finish', who, answers('another name')), /something else/u);
      await assert.rejects(finish(who, { mail: { ...mail, deliver: async () => { throw new Error('no'); } } }), /invitation is saved, but the mail service/u);
      assert.deepEqual(await finish(who), { joined: false });
      const [first, ...more] = invitation(who);
      assert.deepEqual([more, first.email, first.role, first.status, first.fresh], [[], who.to, 'owner', 'pending', 't']);
      assert.deepEqual(sent.splice(0), [{ from: mail.from, to: who.to, subject: 'Join your Notice workspace', text: `Join your workspace: ${ORIGIN}/sign-in#invitation=${first.id}` }]);
      assert.equal(roles(who).length, 3, 'an invitation alone changes nobody');
      const others = () => dump().split('\n').filter(line => [other.id, other.owner, other.helper, other.old, who.helper, 'helper@north'].some(text => line.includes(text))).sort();
      const before = others();
      // They join while finish waits.
      assert.deepEqual(await finish(who, { waitMinutes: 1, mail: { ...mail, deliver: async () => join(who) } }), { joined: true });
      assert.deepEqual(roles(who), ['helper@north.example operator', 'reader@north.example viewer', `${who.to} owner`]);
      assert.deepEqual(live.sql(['auth_session', 'auth_oauth_consent', 'auth_oauth_refresh_token'].map(table => `SELECT 1 FROM noticeos_identity.${table} WHERE user_id='${who.owner}'`).join(' UNION ALL ')
        + ` UNION ALL SELECT 1 FROM noticeos_identity.auth_verification WHERE identifier LIKE '%${who.old}'`), []);
      assert.deepEqual(live.sql(`SELECT email FROM noticeos_identity.auth_user u JOIN noticeos_identity.auth_member m ON m.user_id=u.id WHERE m.organization_id='${shared}' AND u.id='${who.owner}'`), [{ email: who.email }], 'the old account keeps its address and its other workspace');
      assert.deepEqual(others(), before, 'nobody else changes');
      assert.deepEqual(steps(who).map(row => [row.step, row.actor, row.reason, row.version]), ['start', 'invite', 'invite', 'invite', 'finish'].map((step, index) => [step, 'Ada', 'The mailbox closed.', String(index + 1)]));
      await run('check', who);
      assert.match(said.at(-1), /Began: owner@north\.example to new@north\.example\. Task ab-1\. By Ada\.[\s\S]*Done: new@north\.example is the owner/u);
      await assert.rejects(finish(who), /No handover is running/u);
    });

    await t.test('any objection ends it, at every step', async () => {
      const signed = customer('signs-in');
      await start(signed); later(signed); signIn(signed.owner);
      await assert.rejects(finish(signed), /owner@signs-in\.example signed in\. So they can read their email\. The handover is over/u);
      assert.deepEqual([invitation(signed), steps(signed).map(row => row.step)], [[], ['start', 'stop']]);

      const late = customer('late');
      await start(late); later(late); await finish(late);
      live.run(`UPDATE noticeos_identity.auth_invitation SET status='canceled' WHERE organization_id='${late.id}'`);
      await assert.rejects(finish(late), /took back the invitation/u);
      assert.equal(steps(late).at(-1).step, 'stop');

      const joined = customer('joined');
      await start(joined); later(joined); await finish(joined); join(joined); signIn(joined.owner);
      await assert.rejects(finish(joined), /signed in/u);
      assert.deepEqual(roles(joined), [`${joined.email} owner`, 'helper@joined.example operator', 'reader@joined.example viewer'], 'the new address loses what the handover gave it');

      const written = customer('written');
      await start(written);
      await assert.rejects(run('stop', written, answers('')), /still running/u);
      await run('stop', written, answers('The helper wrote that this is not the owner.'));
      later(written);
      await assert.rejects(finish(written), /No handover is running/u);
      assert.deepEqual([steps(written).at(-1).reason, roles(written).length], ['The helper wrote that this is not the owner.', 3]);
      await start(written);
      later(written); await finish(written);
      await run('stop', written, answers('A second objection.'));
      assert.deepEqual(invitation(written).map(row => row.status), ['canceled']);
      sent.length = 0;
    });

    await t.test('a change at the same moment, and an owner added meanwhile, stop finish', async () => {
      const who = customer('moment');
      await start(who); later(who);
      await assert.rejects(run('finish', who, async () => { signIn(who.owner); return who.name; }), /changed at the same moment/u);
      assert.deepEqual([invitation(who), steps(who).map(row => row.step)], [[], ['start']]);
      await assert.rejects(finish(who), /signed in/u);
      const added = customer('added');
      await start(added); later(added);
      live.run(`UPDATE noticeos_identity.auth_member SET role='owner' WHERE organization_id='${added.id}' AND user_id='${added.helper}'`);
      await assert.rejects(finish(added), /people in the workspace have changed/u);
      // The new owner may have removed the old one in the app before finish ran again.
      const removed = customer('removed');
      await start(removed); later(removed); await finish(removed); join(removed);
      live.run(`DELETE FROM noticeos_identity.auth_member WHERE organization_id='${removed.id}' AND user_id='${removed.owner}'`);
      await assert.rejects(run('stop', removed, answers('Late')), /no longer an owner/u);
      assert.deepEqual(await finish(removed), { joined: true });
    });

    await t.test('the two days begin only when the messages are out', async () => {
      const who = customer('mail'), reject = dead => async message => { if (dead.includes(message.to)) throw new Error('refused'); sent.push(message); };
      sent.length = 0;
      await assert.rejects(start(who, { mail: { ...mail, deliver: reject(['objections@notice.example']) } }), /Nobody was told, and nothing was changed/u);
      assert.deepEqual([sent, steps(who)], [[], []]);
      const dead = { mail: { ...mail, deliver: reject([who.old]) } };
      await assert.rejects(run('start', who, answers(who.to, 'Ada', 'Why', 'ab-1', 'objections@notice.example', who.name, 'yes'), dead), /The 2 days have not begun/u);
      assert.deepEqual(steps(who), []);
      assert.deepEqual((await start(who, dead)).refused.map(row => row.email), [who.old]);
      assert.deepEqual(live.sql(`SELECT ops->0->'refused' AS refused, jsonb_array_length(ops->0->'told') AS told FROM noticeos.config_changes WHERE workspace_id='${who.id}'`), [{ refused: `["${who.owner}"]`, told: '2' }]);
    });
  } finally {
    await cluster?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the handover sends mail the way the app does', async () => {
  const root = testFixtureRoot('n-handover-mail-');
  try {
    const settings = path.join(root, 'customer-runtime.json'), mailbox = path.join(root, 'mail');
    const write = value => writeFileSync(settings, JSON.stringify(value), { mode: 0o600 });
    mkdirSync(mailbox);
    assert.throws(() => handoverMail(settings, mailbox), /cannot be read/u);
    write({ mailRecipients: ['A@shop.example'] });
    assert.throws(() => handoverMail(settings, mailbox), /names no address of the app/u);
    const local = handoverMail(settings, mailbox, { address: 'http://127.0.0.1:5173' });
    assert.deepEqual([local.origin, local.accepts('a@shop.example'), local.accepts('b@shop.example')], ['http://127.0.0.1:5173', true, false]);
    local.deliver({ from: local.from, to: 'a@shop.example', subject: 'Hello', text: 'Text' });
    assert.equal(JSON.parse(readFileSync(path.join(mailbox, readdirSync(mailbox)[0]), 'utf8')).to, 'a@shop.example');
    assert.throws(() => handoverMail(settings, undefined, { address: ORIGIN }), /has no mail service/u);
    write({ towerOrigin: ORIGIN, mailDelivery: 'relay.json', demoWorkspaceId: 'demo' });
    assert.throws(() => handoverMail(settings), /mail service of this server cannot be read/u);
    writeFileSync(path.join(root, 'relay.json'), JSON.stringify({ format: 'noticeos-identity-smtp/1', from: 'notice@notice.example', url: 'smtps://relay.example', username: 'fixture', password: randomBytes(8).toString('hex') }), { mode: 0o600 });
    const relay = handoverMail(settings, mailbox, { address: 'http://127.0.0.1:5173' });
    assert.deepEqual([relay.origin, relay.from, relay.demo, relay.accepts('anyone@shop.example')], [ORIGIN, 'notice@notice.example', 'demo', true]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
