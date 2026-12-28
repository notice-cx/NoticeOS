// The deletion of one customer on real containers: the app in customer mode,
// two invented customers, and one of them working through the whole deletion.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../test-config-isolation.mjs';
import { archiveHost, enrollCustomers, FILES, reportKey, reportText } from './customer-restore-rehearsal.mjs';
export { storeCustomerFiles } from './customer-restore-rehearsal.mjs';

export async function rehearse({ t, base, state, project, image, ownerSql, north, south, site, signIn, origin }) {
  const sql = async text => { const result = await ownerSql(text); assert.equal(result.code, 0, result.stderr); return result.stdout.trim(); };
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  const postgres = `${project}-postgres-1`, app = `${project}-noticeos-1`;
  await enrollCustomers(sql, { north, south, site });
  north.headers = await signIn(north.email, north.id);
  south.headers = await signIn(south.email, south.id);
  const read = who => fetch(`${origin}/api/assets/${site}`, { headers: who.headers, signal: AbortSignal.timeout(20_000) }).then(async response => { await response.arrayBuffer(); return response.status; });
  const note = text => fetch(`${origin}/api/assets/${site}/annotations`, { method: 'POST', signal: AbortSignal.timeout(20_000),
    headers: { origin, 'content-type': 'application/json', ...south.headers }, body: JSON.stringify({ kind: 'external', at: new Date().toISOString(), note: text }) }).then(response => response.status);
  assert.deepEqual([await read(north), await read(south)], [200, 200]);

  const folder = path.join(base, 'server'), reports = path.join(state, '.local/compose-customer/customer/reports');
  fs.mkdirSync(folder, { mode: 0o700 });
  fs.symlinkSync(state, path.join(folder, 'state'));
  fs.writeFileSync(path.join(folder, 'installation.env'), `COMPOSE_PROJECT_NAME="${project}"\nNOTICEOS_APP_IMAGE="${image}"\nNOTICEOS_APP_UID="${process.getuid()}"\n`);
  for (const who of [north, south]) for (const parent of [reports, path.join(folder, 'restored-workspaces')]) {
    fs.mkdirSync(path.join(parent, who.id, 'shop'), { recursive: true });
    fs.writeFileSync(path.join(parent, who.id, 'shop', 'report.json'), who.name);
  }
  // Every record except the readings, which are compared by a checksum.
  const records = () => docker('exec', '-u', 'postgres', postgres, 'pg_dump', '--host=/var/run/postgresql', '--username=postgres', '--data-only', '--inserts',
    '--exclude-table-data=noticeos.signal_observations', 'noticeos').split('\n').filter(line => line.startsWith('INSERT'));
  const readings = who => sql(`COPY (SELECT count(*) || ' ' || coalesce(md5(string_agg(o::text, '' ORDER BY series_id, observed_date, run_seq)), '') FROM noticeos.signal_observations o WHERE workspace_id='${who.id}') TO STDOUT`);
  // What the app itself writes for a customer who is at work.
  const quiet = line => !/ noticeos\.(annotations|workspace_counters|workspace_mutation_audit|hosted_\w+|job_runs) | noticeos_identity\.auth_(session|rate_limit|verification) /u.test(line);
  const ofSouth = lines => lines.filter(line => [south.id, south.user, south.email].some(text => line.includes(text)) && quiet(line)).sort();
  const before = ofSouth(records()), readingsBefore = await readings(south);
  assert.ok(before.length > 1000);

  const run = (args, answers = [], { stopAt } = {}) => new Promise(resolve => {
    const started = performance.now();
    const child = spawn('sh', [path.join(REPO_ROOT, 'deploy/cloud/delete-customer.sh'), args[0], folder, ...args.slice(1)], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', stopped = false;
    child.stdout.setEncoding('utf8').on('data', text => {
      stdout += text;
      if (!stopAt || stopped || !stdout.includes(stopAt)) return;
      stopped = true;
      const tool = docker('ps', '--quiet', '--no-trunc', '--filter', `volume=${project}_pg-backup-socket`).split('\n').filter(id => id && !docker('inspect', '--format', '{{.Name}}', id).includes(postgres));
      for (const id of tool) docker('kill', id);
    });
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    child.stdin.on('error', () => {});
    child.stdin.end(answers.map(answer => `${answer}\n`).join(''));
    child.once('close', code => resolve({ code, stdout, stderr, seconds: (performance.now() - started) / 1000 }));
  });
  // South keeps writing and reading through the app for as long as the deletion takes.
  let working = true;
  const seen = { writes: 0, slowest: 0, refused: [], north: new Set() };
  const southWorks = (async () => {
    while (working) {
      const started = performance.now();
      const status = await note(`During ${seen.writes}`);
      seen.slowest = Math.max(seen.slowest, performance.now() - started);
      if (status === 201) seen.writes++; else seen.refused.push(status);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  })();
  const name = await sql(`COPY (SELECT display_name FROM noticeos.workspaces WHERE workspace_id='${north.id}') TO STDOUT`);
  try {
    const checked = await run(['check', north.id]);
    assert.equal(checked.code, 0, checked.stderr);
    assert.match(checked.stdout, /^Nothing was changed\.[\s\S]*Report files: 1,000 files[\s\S]*customer-runtime\.json names it in workspaces/u);
    const wrong = await run(['delete', north.id], ['South']);
    assert.deepEqual([wrong.code, wrong.stderr.trim()], [1, 'That is something else. Nothing was changed.']);
    assert.equal(await read(north), 200);
    const killed = await run(['delete', north.id], [name], { stopAt: 'Closed the workspace' });
    assert.notEqual(killed.code, 0, 'the first deletion was killed');
    seen.north.add(await read(north));
    const deleted = await run(['delete', north.id], [name]);
    assert.equal(deleted.code, 0, deleted.stderr);
    seen.north.add(await read(north));
    await new Promise(resolve => setTimeout(resolve, 1000));
    working = false;
    await southWorks;
    t.diagnostic(checked.stdout.trim());
    t.diagnostic(deleted.stdout.trim());
    t.diagnostic(JSON.stringify({ checkSeconds: checked.seconds, deleteSeconds: deleted.seconds, southWrites: seen.writes, southSlowestMs: Math.round(seen.slowest),
      app: docker('inspect', '--format', '{{.State.Status}} {{.State.Health.Status}}', app).trim() }));
  } finally { working = false; await southWorks; }

  assert.deepEqual(seen.refused, [], 'every write of the other customer succeeded');
  assert.equal([...seen.north].includes(200), false, 'the deleted customer’s sign-in opens nothing');
  const after = records();
  assert.deepEqual(after.filter(line => [north.id, north.user ?? north.email, north.email].some(text => line.includes(text))).map(line => line.split(' ')[2]), after.filter(line =>
    line.includes(north.id) && line.includes('workspace_address_claims')).map(() => 'noticeos_identity.workspace_address_claims'));
  assert.deepEqual(ofSouth(after), before);
  assert.deepEqual([await readings(north), await readings(south)], ['0', readingsBefore]);
  assert.deepEqual([reports, path.join(folder, 'restored-workspaces')].map(parent => fs.readdirSync(parent).filter(entry => /^[0-9a-f-]{36}$/u.test(entry))), [[south.id], [south.id]]);

  // The settings file still names the deleted customer. The app starts again for
  // the other one, and stops when the deletion is not on its list.
  const health = () => docker('inspect', '--format', '{{.State.Status}} {{.State.Health.Status}}', app).trim();
  const until = async (wanted, what) => {
    for (const limit = Date.now() + 90_000; Date.now() < limit;) {
      if (wanted()) return;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.fail(`${what}: ${health()}`);
  };
  const log = () => fs.readFileSync(path.join(state, '.local/compose-customer/app.log'), 'utf8');
  const list = path.join(state, '.local/compose-customer/deleted-workspaces.json');
  docker('restart', app);
  await until(() => health() === 'running healthy', 'the app starts without the deleted customer');
  assert.deepEqual([await read(south), await note('After the restart')], [200, 201]);
  assert.ok(log().includes(`customer-runtime.json still names workspace ${north.id}, whose deletion began on`));
  t.diagnostic(docker('exec', app, 'node', 'deploy/compose/entrypoint.mjs', 'customer-check').trim());
  fs.renameSync(list, `${list}.away`);
  docker('restart', app);
  await until(() => log().includes('NoticeOS customer runtime refused. The existing database must contain exactly the prepared customer workspace.'), 'the app stops when the deletion is not on the list');
  assert.notEqual(health(), 'running healthy');
  fs.renameSync(`${list}.away`, list);
  docker('restart', app);
  await until(() => health() === 'running healthy', 'the app starts again');

  // Then the other customer's helper: a person's account, while their workspace stays.
  const person = await run(['delete', 'person'], [south.email, south.email]);
  assert.match(person.stderr, /They are the only owner of South/u);
  assert.equal(await read(south), 200);
}

/** Run once the app is stopped again: the other customer's report files are whole, and the deleted one has none. */
export async function verifyCustomerFiles({ state, customers: [north, south] }) {
  const host = archiveHost(state);
  try {
    const bucket = await host.getR2Bucket('ARCHIVE');
    for (let index = 0; index < FILES; index++) assert.equal(await (await bucket.get(reportKey(south, index)))?.text(), reportText(south, index), `South ${index}`);
    assert.deepEqual((await bucket.list({ prefix: `workspaces/${north.id}/` })).objects, []);
  } finally { await host.dispose(); }
  const store = path.join(state, '.wrangler/state/v3/r2');
  for (const entry of fs.readdirSync(store, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert.equal(fs.readFileSync(path.join(entry.parentPath, entry.name)).includes(north.id), false, entry.name);
  }
}
