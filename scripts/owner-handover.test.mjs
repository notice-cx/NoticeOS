import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { handoverMail, handOver, HANDOVER_RECORD, LAST_HOURS } from './owner-handover.mjs';
import { findPostgres } from './postgres-dev.mjs';
import { applyMigrations } from './postgres-migrate.mjs';
import { openOnLoopbackPort } from './postgres-test-cluster.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';
import { skipWithoutPostgres } from './test/postgres-skip.mjs';
import { restoreSession } from './workspace-database.mjs';

const ORIGIN = 'https://notice.example';

test('a workspace changes hands only after two quiet days, and nobody shares it before', { timeout: 240_000 }, async t => {
  const root = testFixtureRoot('n-owner-handover-'), tools = findPostgres();
  let cluster;
  try {
    cluster = await skipWithoutPostgres(t, () => openOnLoopbackPort(path.join(root, 'live'), tools));
    if (!cluster) return;
    applyMigrations(cluster);
    const live = restoreSession(tools, { host: cluster.socketDir, port: cluster.loopbackPort, database: 'noticeos_dev' });
    const person = (id, email) => `INSERT INTO noticeos_identity.auth_user (id,name,email,email_verified) VALUES ('${id}','','${email}',true);`;
    const member = (workspace, id, role) => `INSERT INTO noticeos_identity.auth_member (organization_id,user_id,role,created_at) VALUES ('${workspace}','${id}','${role}',now());`;
    const signIn = (id, ends = "now() + interval '7 days'", token = randomUUID()) => live.run(`INSERT INTO noticeos_identity.auth_session (user_id,token,expires_at,updated_at,ip_address,user_agent) VALUES ('${id}','${token}',${ends},now(),'192.0.2.1','Browser');`);
    const agent = id => { const client = `agent-${randomUUID()}`; return `INSERT INTO noticeos_identity.auth_oauth_client (client_id,name,redirect_uris) VALUES ('${client}','Agent','[]');
      INSERT INTO noticeos_identity.auth_oauth_consent (client_id,user_id,scopes,created_at,updated_at) VALUES ('${client}','${id}','[]',now(),now());
      INSERT INTO noticeos_identity.auth_oauth_refresh_token (token,client_id,user_id,expires_at,created_at,scopes) VALUES ('${randomUUID()}','${client}','${id}',now() + interval '1 day',now(),'[]');`; };
    /** What is left of a person's sign-ins, beside the ended records without a trace of the browser. */
    const signedIn = id => `SELECT 1 FROM noticeos_identity.auth_session WHERE user_id='${id}' AND (expires_at > now() OR ip_address IS NOT NULL OR user_agent IS NOT NULL)`;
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
    const invitation = who => live.sql(`SELECT id, email, role, status, expires_at > now() AS open FROM noticeos_identity.auth_invitation WHERE organization_id='${who.id}'`);
    /** What the app does when the invited person enters their emailed code: nothing, unless their invitation still works. */
    const join = who => live.run(`BEGIN; ${person(who.fresh, who.to)}
      INSERT INTO noticeos_identity.auth_member (organization_id,user_id,role,created_at)
        SELECT organization_id,'${who.fresh}',role,now() FROM noticeos_identity.auth_invitation WHERE organization_id='${who.id}' AND email='${who.to}' AND status='pending' AND expires_at > now();
      UPDATE noticeos_identity.auth_invitation SET status='accepted' WHERE organization_id='${who.id}' AND email='${who.to}' AND status='pending' AND expires_at > now(); COMMIT;`);
    /** They join, and the command breaks off before it sees them. */
    const joinUnseen = who => assert.rejects(finish(who, { mail: { ...mail, deliver: async () => { join(who); throw new Error('cut off'); } } }), /did not accept the invitation/u);
    const dump = () => execFileSync(path.join(path.dirname(tools.psql), 'pg_dump'), [...live.arguments, '--no-password', '--data-only', '--inserts', '--restrict-key=fixture'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

    await t.test('check changes nothing and names what start would refuse', async () => {
      const north = customer('check');
      live.run(`INSERT INTO noticeos.assets (workspace_id,asset_id,display_name,status,is_os,sense_only,created_at,updated_at) VALUES ('${north.id}','shop','Shop','live',false,false,now(),now())`);
      const before = dump();
      assert.equal((await run('check', north)).obstacle, null);
      assert.match(said.at(-1), /^Nothing was changed\.[\s\S]*Products: Shop\. Connections: none\.[\s\S]*owner@check\.example, owner, signed out everywhere, with no sign-in on record\n[\s\S]*Agents the owner allowed: 1\. Their other workspaces: Shared \(viewer\)\.[\s\S]*start is possible\.$/u);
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
      live.run(`INSERT INTO noticeos_identity.auth_invitation (organization_id,email,role,status,expires_at,inviter_id) VALUES ('${who.id}','waits@answers.example','viewer','pending',now() + interval '1 day','${who.owner}')`);
      for (const [lines, expected] of [[['not an address'], /not an email address/u], [[`helper@answers.example`], /already in the workspace/u], [[who.to, ''], /Name the person who decided/u],
        [[who.to, 'Ada', 'Why', 'ab-1', 'objections@notice.example', 'another name'], /something else/u], [['waits@answers.example'], /invitation as viewer is already waiting for waits@answers\.example, until 20/u]]) await assert.rejects(run('start', who, answers(...lines)), expected);
      await assert.rejects(start(who, { mail: { ...mail, accepts: email => email !== who.to } }), /new@answers\.example is not among them/u);
      await assert.rejects(finish(who), /No handover is running/u);
      await assert.rejects(run('stop', who), /No handover is running/u);
      assert.deepEqual([steps(who), sent], [[], []]);
    });

    await t.test('two days, one invitation, and then the old owner has nothing left', async () => {
      const who = customer('north'), other = customer('other');
      await start(who);
      assert.deepEqual(sent.map(message => message.to), ['objections@notice.example', who.old, 'helper@north.example', 'reader@north.example']);
      for (const { subject, text, from, replyTo } of sent.splice(0)) {
        assert.deepEqual([from, replyTo], [mail.from, 'objections@notice.example'], 'a reply reaches the mailbox for objections');
        assert.ok(subject.length <= 128 && Buffer.byteLength(text) <= 2048);
        for (const part of [who.name, who.old, who.to, 'reply to this message or write to objections@notice.example', `${ORIGIN}/sign-in`, 'within 2 days, by 20']) assert.ok(text.includes(part), part);
      }
      assert.deepEqual(roles(who), [`${who.email} owner`, 'helper@north.example operator', 'reader@north.example viewer']);
      await assert.rejects(start(who), /already running/u);
      later(who, 47);
      await assert.rejects(finish(who), /The 2 days are not over/u);
      assert.deepEqual([sent, invitation(who)], [[], []]);
      later(who, 1);
      await assert.rejects(run('finish', who, answers('another name')), /something else/u);
      await assert.rejects(finish(who, { mail: { ...mail, deliver: async () => { throw new Error('no'); } } }), /did not accept the invitation/u);
      said.length = 0;
      assert.deepEqual(await finish(who), { joined: false });
      assert.match(said[0], /^The handover from owner@north\.example to new@north\.example: decided by Ada, task ab-1\. The mailbox closed\.\nThe messages went out 20.*finish works from 20.* until 20.*\nTold: owner@north\.example, helper@north\.example, reader@north\.example\.\nBefore you go on, look for an objection in the mailbox objections@notice\.example, and for a message that came back/u);
      const [first, ...more] = invitation(who);
      assert.deepEqual([more, first.email, first.role, first.status, first.open], [[], who.to, 'viewer', 'pending', 'f'], 'the link works only while finish waits');
      assert.deepEqual(sent.splice(0), [{ from: mail.from, to: who.to, subject: 'Join your Notice workspace', text: `Join your workspace: ${ORIGIN}/sign-in#invitation=${first.id}` }]);
      assert.equal(roles(who).length, 3, 'an invitation alone changes nobody');
      const others = () => dump().split('\n').filter(line => [other.id, other.owner, other.helper, other.old, who.helper, 'helper@north'].some(text => line.includes(text))).sort();
      const before = others();
      // They join while finish waits.
      let meanwhile;
      assert.deepEqual(await finish(who, { waitMinutes: 1, mail: { ...mail, deliver: async () => { join(who); meanwhile = roles(who); } } }), { joined: true });
      assert.deepEqual(meanwhile, [`${who.email} owner`, 'helper@north.example operator', 'reader@north.example viewer', `${who.to} viewer`], 'the new address owns nothing before the old owner is out');
      assert.match(said.at(-1), /^new@north\.example is the only owner\. owner@north\.example is out/u);
      assert.deepEqual(roles(who), ['helper@north.example operator', 'reader@north.example viewer', `${who.to} owner`]);
      assert.deepEqual(live.sql([signedIn(who.owner), ...['auth_oauth_consent', 'auth_oauth_refresh_token'].map(table => `SELECT 1 FROM noticeos_identity.${table} WHERE user_id='${who.owner}'`)].join(' UNION ALL ')
        + ` UNION ALL SELECT 1 FROM noticeos_identity.auth_verification WHERE identifier LIKE '%${who.old}'`), []);
      assert.deepEqual(live.sql(`SELECT email FROM noticeos_identity.auth_user u JOIN noticeos_identity.auth_member m ON m.user_id=u.id WHERE m.organization_id='${shared}' AND u.id='${who.owner}'`), [{ email: who.email }], 'the old account keeps its address and its other workspace');
      assert.deepEqual(others(), before, 'nobody else changes');
      assert.deepEqual(steps(who).map(row => [row.step, row.actor, row.reason, row.version]), ['send', 'start', 'invite', 'invite', 'close', 'invite', 'finish'].map((step, index) => [step, step === 'close' ? 'hand-over-owner.sh' : 'Ada', 'The mailbox closed.', String(index + 1)]));
      await run('check', who);
      assert.match(said.at(-1), /Began: owner@north\.example to new@north\.example\. Task ab-1\. By Ada\.[\s\S]*Done: new@north\.example is the owner/u);
      await assert.rejects(finish(who), /No handover is running/u);
    });

    await t.test('a sign-in after the message ends it, also one that was signed out or has run out', async () => {
      const before = who => [`${who.email} owner`, `helper@${who.slug}.example operator`, `reader@${who.slug}.example viewer`];
      for (const [slug, ends] of [['signs-in', undefined], ['signs-out', 'now()'], ['ran-out', "now() - interval '1 second'"]]) {
        const who = { ...customer(slug), slug };
        await start(who); later(who); signIn(who.owner, ends);
        await run('check', who);
        assert.match(said.at(-1), /signed in on 20.*, after the message about new@\S+\. So they can read their email\. That ends the handover: run stop\./u);
        await assert.rejects(finish(who), /signed in on 20.*So they can read their email\. The handover is over\. new@\S+ had not joined\. owner@\S+ is the only owner\. Everybody in it has the role they had before\.$/u);
        assert.deepEqual([invitation(who), steps(who).map(row => [row.step, row.actor]), roles(who)], [[], [['send', 'Ada'], ['start', 'Ada'], ['stop', 'hand-over-owner.sh']], before(who)]);
      }
      // Only a sign-in after the message counts: the next try starts from here.
      const again = { ...customer('again'), slug: 'again' };
      signIn(again.owner, "now() - interval '1 second'");
      await start(again); later(again);
      assert.match(said.find(line => line.startsWith('This message goes to owner@again.example')), /owner@again\.example is signed out everywhere, last signed in 20/u);
      assert.deepEqual(await finish(again), { joined: false });
    });

    await t.test('an objection to one handover outlives the handover of the same person\'s other workspace', async () => {
      const first = customer('first'), second = { ...customer('second'), owner: first.owner }, token = randomUUID();
      live.run(`UPDATE noticeos_identity.auth_member SET user_id='${first.owner}' WHERE organization_id='${second.id}' AND role='owner';`);
      await start(first); later(first);
      // They object by signing in, and sign out again. Their other workspace is handed over after that.
      signIn(first.owner, 'now()', token);
      await start(second); later(second);
      assert.deepEqual(await finish(second, { waitMinutes: 1, mail: { ...mail, deliver: async () => join(second) } }), { joined: true });
      const kept = live.sql(`SELECT token, expires_at <= now() AS ended, ip_address, user_agent FROM noticeos_identity.auth_session WHERE user_id='${first.owner}'`);
      assert.deepEqual(kept.map(row => [row.token === token, row.ended, row.ip_address, row.user_agent]), [[false, 't', null, null]]);
      await assert.rejects(finish(first), /owner@first\.example signed in on 20.*The handover is over\./u);
      assert.equal(roles(first)[0], `${first.email} owner`);
      sent.length = 0;
    });

    await t.test('using Notice moves the end of a sign-in, and that neither hides one nor ends a handover', async () => {
      /** What the app does when somebody uses a sign-in: a later end, and the same beginning. */
      const use = (who, ends = "now() + interval '7 days'") => live.run(`UPDATE noticeos_identity.auth_session SET expires_at=${ends}, updated_at=now() WHERE user_id='${who.owner}'`);
      const began = (who, at) => live.run(`UPDATE noticeos_identity.auth_session SET created_at=${at} WHERE user_id='${who.owner}'`);
      const who = customer('uses');
      // Signed in two months ago and used until yesterday: open, and then over a week later.
      signIn(who.owner); began(who, "now() - interval '60 days'");
      await assert.rejects(start(who), /still signed in somewhere, until 20.* or longer if that browser is used\. There they can invite/u);
      use(who, "now() - interval '1 second'");
      await start(who); later(who);
      assert.deepEqual(await finish(who), { joined: false }, 'a sign-in that was used for long and ran out before the message is no objection');
      // One made after the message, also when it was used since.
      signIn(who.owner); use(who);
      await assert.rejects(finish(who), /signed in on 20.*, after the message about new@uses\.example\. So they can read their email\. The handover is over\./u);
      // An old one that was renewed at the moment it ran out, so that start did not see it.
      const late = customer('renewed-late');
      signIn(late.owner, "now() - interval '1 second'");
      await start(late); later(late); use(late);
      await run('check', late);
      assert.match(said.at(-1), /owner@renewed-late\.example is still signed in somewhere, since 20.*That ends the handover: run stop\./u);
      await assert.rejects(finish(late), /is still signed in somewhere, since 20.*In that browser they can invite their new address as an owner themselves\. The handover is over\./u);
      assert.equal(steps(late).at(-1).step, 'stop');
    });

    await t.test('after an objection nobody keeps what the handover gave them', async () => {
      const late = customer('late');
      await start(late); later(late); await finish(late); join(late);
      assert.equal(roles(late).length, 3, 'a link that is opened an hour later lets nobody in');
      live.run(`UPDATE noticeos_identity.auth_invitation SET status='canceled' WHERE organization_id='${late.id}'`);
      await assert.rejects(finish(late), /took back the invitation/u);
      assert.equal(steps(late).at(-1).step, 'stop');

      // The new address joined, allowed an agent and asked for a code. An invitation of theirs cannot come from the app, and goes all the same.
      const left = who => live.sql([signedIn(who.fresh), ...['auth_oauth_consent', 'auth_oauth_refresh_token'].map(table => `SELECT 1 FROM noticeos_identity.${table} WHERE user_id='${who.fresh}'`)].join(' UNION ALL ')
        + ` UNION ALL SELECT 1 FROM noticeos_identity.auth_verification WHERE identifier LIKE '%${who.to}' UNION ALL SELECT 1 FROM noticeos_identity.auth_invitation WHERE inviter_id='${who.fresh}' AND status='pending'`).length;
      const settle = who => {
        const [{ id }] = invitation(who);
        live.run(`${agent(who.fresh)} INSERT INTO noticeos_identity.auth_verification (identifier,value,expires_at) VALUES ('invitation:${id}:sign-in-otp-${who.to}','hash',now()),('sign-in:sign-in-otp-${who.to}','hash',now());
          INSERT INTO noticeos_identity.auth_invitation (organization_id,email,role,status,expires_at,inviter_id) VALUES ('${who.id}','friend@${who.to.split('@')[1]}','owner','pending',now() + interval '1 day','${who.fresh}');`);
        signIn(who.fresh);
        assert.equal(left(who), 6);
      };
      const joined = customer('joined');
      await start(joined); later(joined); await joinUnseen(joined); settle(joined); signIn(joined.owner, 'now()');
      await assert.rejects(finish(joined), /new@joined\.example was viewer and is out, with the agents they allowed\. owner@joined\.example is the only owner\. Everybody in it has the role they had before\.$/u);
      assert.deepEqual([roles(joined), left(joined)], [[`${joined.email} owner`, 'helper@joined.example operator', 'reader@joined.example viewer'], 0]);

      // With another workspace here, they keep what serves that one: their sign-in, its code and their agent.
      const known = customer('known');
      await start(known); later(known); await joinUnseen(known); settle(known);
      await run('check', known);
      assert.match(said.at(-1), /new@known\.example has joined as viewer and can read the products, revenue and costs\. Run finish or stop today\./u);
      live.run(member(shared, known.fresh, 'viewer'));
      await run('stop', known, answers('Bo', 'The helper wrote that this is not the owner.'));
      assert.deepEqual([roles(known).length, left(known), steps(known).at(-1).actor, steps(known).at(-1).reason], [3, 4, 'Bo', 'The helper wrote that this is not the owner.']);

      const written = customer('written');
      await start(written);
      await assert.rejects(run('stop', written, answers('')), /Name the person who ends it\. The handover is still running/u);
      await assert.rejects(run('stop', written, answers('Bo', '')), /Say who objected\. The handover is still running/u);
      await run('stop', written, answers('Bo', 'The helper wrote that this is not the owner.'));
      later(written);
      await assert.rejects(finish(written), /No handover is running/u);
      await start(written);
      later(written); await finish(written);
      await run('stop', written, answers('Bo', 'A second objection.'));
      assert.deepEqual(invitation(written).map(row => row.status), ['canceled']);

      // The objection arrives while finish waits, and somebody runs stop in a second window.
      const waited = customer('waited');
      await start(waited); later(waited);
      await assert.rejects(finish(waited, { waitMinutes: 1, mail: { ...mail, deliver: () => run('stop', waited, answers('Bo', 'The helper called.')) } }),
        /^Error: The handover was ended on 20.* by Bo, while this command was running\. It changed nothing more\. The reason given: The helper called\.$/u);
      assert.deepEqual(steps(waited).map(row => [row.step, row.actor]), [['send', 'Ada'], ['start', 'Ada'], ['invite', 'Ada'], ['stop', 'Bo']], 'one ending, with the reason that was given');

      const twice = customer('twice');
      await start(twice); later(twice);
      await assert.rejects(finish(twice, { waitMinutes: 1, mail: { ...mail, deliver: async () => { join(twice); await finish(twice); } } }), /Another finish completed this handover on 20.*This one changed nothing more\./u);
      assert.deepEqual([steps(twice).at(-1).step, roles(twice).at(-1)], ['finish', 'new@twice.example owner']);
      sent.length = 0;
    });

    await t.test('the closing sentence comes from a new look, and the workspace keeps its last owner', async () => {
      const made = customer('made');
      await start(made); later(made); await joinUnseen(made);
      // The old owner signed in, made the new address an owner in the app, and left.
      live.run(`UPDATE noticeos_identity.auth_member SET role='owner' WHERE organization_id='${made.id}' AND user_id='${made.fresh}'; DELETE FROM noticeos_identity.auth_member WHERE organization_id='${made.id}' AND user_id='${made.owner}'`);
      await assert.rejects(finish(made), /people in the workspace have changed/u);
      await run('stop', made, answers('Bo', 'They did it themselves.'));
      assert.match(said.at(-1), /new@made\.example stays, because the workspace would have no owner without them\. new@made\.example is the only owner\. Not as before the handover: new@made\.example is owner now, somebody who was in it is gone\./u);
      assert.deepEqual(roles(made), ['helper@made.example operator', 'reader@made.example viewer', 'new@made.example owner']);

      const other = customer('other-owner');
      await start(other); later(other);
      live.run(`UPDATE noticeos_identity.auth_member SET role='owner' WHERE organization_id='${other.id}' AND user_id='${other.helper}'`);
      await assert.rejects(finish(other), /people in the workspace have changed/u);
      await run('stop', other, answers('Bo', 'There is a second owner.'));
      assert.match(said.at(-1), /Its owners are owner@other-owner\.example, helper@other-owner\.example\. Not as before the handover: helper@other-owner\.example is owner now\./u);
    });

    await t.test('a change at the same moment stops finish, and the sixth day is the last', async () => {
      const who = customer('moment');
      await start(who); later(who);
      await assert.rejects(run('finish', who, async () => { signIn(who.owner); return who.name; }), /changed at the same moment/u);
      assert.deepEqual([invitation(who), steps(who).map(row => row.step)], [[], ['send', 'start']]);
      await assert.rejects(finish(who), /signed in/u);

      for (const [slug, action] of [['too-late', finish], ['too-late-again', start]]) {
        const slow = customer(slug);
        await start(slow); later(slow); await joinUnseen(slow); later(slow, LAST_HOURS - 48);
        await assert.rejects(action(slow), /The last day to finish was 20.*The handover is over\..*is the only owner\..*To try again, run start\. Everyone gets a new message\./u);
        assert.deepEqual([roles(slow).length, steps(slow).at(-1).step, steps(slow).at(-1).reason], [3, 'stop', 'Nobody finished it in time.']);
        await start(slow);
      }
      sent.length = 0;
    });

    await t.test('the deadline holds during confirmation, the wait and the final transaction', async () => {
      for (const stage of ['confirm', 'wait', 'transfer']) {
        const who = customer(stage);
        await start(who);
        later(who, LAST_HOURS - 1);
        let expired = false;
        // Let the database see expiry before the last write while earlier reads see time left.
        if (stage === 'transfer') { await joinUnseen(who); later(who, 2); }
        const clock = { ...live, sql(query) {
          const rows = live.sql(query);
          if (rows[0]?.now && (expired || stage === 'transfer')) {
            rows[0].now = new Date(Date.parse(rows[0].now) + (expired ? 2 : -2) * 3600000).toISOString();
          }
          return rows;
        } };
        const ask = () => { expired = stage === 'confirm'; return who.name; };
        const deliver = async () => {
          assert.equal(stage, 'wait');
          const [invite] = live.sql(`SELECT expires_at <= changed_at + interval '${LAST_HOURS} hours' AS bounded
            FROM noticeos_identity.auth_invitation JOIN noticeos.config_changes ON organization_id=workspace_id
            WHERE workspace_id='${who.id}' AND ops->0->>'step'='start'`);
          assert.equal(invite.bounded, 't');
          expired = true;
        };
        await assert.rejects(run('finish', who, ask, { live: clock, mail: { ...mail, deliver } }), /The last day to finish was/u);
        assert.equal(steps(who).at(-1).step, 'stop');
        assert.deepEqual(roles(who), [`${who.email} owner`, `helper@${stage}.example operator`, `reader@${stage}.example viewer`]);
        assert.ok(invitation(who).every(invite => invite.status !== 'pending'));
      }
      sent.length = 0;
    });

    await t.test('the two days begin only when the messages are out', async () => {
      const who = customer('mail'), reject = dead => async message => { if (dead.includes(message.to)) throw new Error('refused'); sent.push(message); };
      sent.length = 0;
      await assert.rejects(start(who, { mail: { ...mail, deliver: reject(['objections@notice.example']) } }), /Nobody was told, and nothing was changed/u);
      assert.deepEqual([sent, steps(who)], [[], []]);
      const dead = { mail: { ...mail, deliver: reject([who.old]) } };
      await assert.rejects(run('start', who, answers(who.to, 'Ada', 'Why', 'ab-1', 'objections@notice.example', who.name, 'yes'), dead), /The 2 days have not begun/u);
      assert.deepEqual(steps(who).map(row => row.step), ['send']);
      await run('check', who);
      assert.match(said.at(-1), /The messages went out, and the 2 days have not begun\.\nstart is possible\.$/u);
      await assert.rejects(finish(who), /No handover is running/u);
      assert.deepEqual((await start(who, dead)).refused.map(row => row.email), [who.old]);
      const recorded = JSON.parse(live.sql(`SELECT ops->0->'people' AS people FROM noticeos.config_changes WHERE workspace_id='${who.id}' AND ops->0->>'step'='start'`)[0].people);
      assert.deepEqual(recorded.map(row => [row.person, row.role, row.told]), [[who.owner, 'owner', false], [who.helper, 'operator', true], [who.reader, 'viewer', true]]);
      await run('check', who);
      assert.match(said.at(-1), /Told: helper@mail\.example, reader@mail\.example\.\nNot told, because the mail service refused the message: owner@mail\.example\./u);

      // With a dead mailbox and nobody else in the workspace, no one there can object.
      const alone = customer('alone'), only = { mail: { ...mail, deliver: reject([alone.old]) } }, nobody = /Nobody in the workspace could be told\. Only objections@notice\.example got the message, so nobody there knows that they can object\./u;
      live.run(`DELETE FROM noticeos_identity.auth_member WHERE organization_id='${alone.id}' AND user_id<>'${alone.owner}'`);
      said.length = 0;
      await start(alone, only); later(alone);
      assert.match(said.find(line => line.startsWith('The mail service did not accept')), nobody);
      said.length = 0;
      await finish(alone);
      assert.match(said[0], nobody);
    });

    await t.test('a sign-in after the first message is an objection, also before the two days begin', async () => {
      const objects = /signed in on 20.*, after the message about new@\S+\. So they can read their email\. That is an objection\. The 2 days have not begun, and nobody's access has changed\. Ask them before you run start again\.$/u;
      const deaf = who => ({ mail: { ...mail, deliver: async message => { if (message.to === `helper@${who.old.split('@')[1]}`) throw new Error('refused'); } } });
      // The mail service refuses one address, the operator stops, and the old owner signs in and out before the next start.
      const between = customer('between');
      await assert.rejects(run('start', between, answers(between.to, 'Ada', 'Why', 'ab-1', 'objections@notice.example', between.name, ''), deaf(between)), /If owner@between\.example signs in before that, it counts as an objection\./u);
      signIn(between.owner, 'now()');
      await run('check', between);
      assert.match(said.at(-1), /start would refuse: owner@between\.example signed in on /u);
      await assert.rejects(start(between), objects);
      assert.deepEqual(steps(between).map(row => [row.step, row.actor]), [['send', 'Ada'], ['stop', 'hand-over-owner.sh']]);
      // They were asked, and it begins with new messages.
      await start(between);
      assert.deepEqual(steps(between).map(row => row.step), ['send', 'stop', 'send', 'start']);
      later(between);
      assert.deepEqual(await finish(between), { joined: false });

      // They sign in and out while the messages are still going out.
      const during = customer('during');
      await assert.rejects(start(during, { mail: { ...mail, deliver: async message => { if (message.to === 'reader@during.example') signIn(during.owner, 'now()'); } } }), objects);
      assert.deepEqual([steps(during).map(row => row.step), roles(during).length], [['send', 'stop'], 3]);

      const grown = customer('grown');
      await assert.rejects(start(grown, { mail: { ...mail, deliver: async message => { if (message.to === 'reader@grown.example') live.run(`UPDATE noticeos_identity.auth_member SET role='viewer' WHERE organization_id='${grown.id}' AND user_id='${grown.helper}'`); } } }), /changed while the messages went out\. The 2 days have not begun/u);
      assert.deepEqual(steps(grown).map(row => row.step), ['send']);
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
