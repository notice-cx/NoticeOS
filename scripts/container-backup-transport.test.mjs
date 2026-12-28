import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import asyncFs from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { BACKUP_PATHS } from './container-backup-profile.mjs';
import { readLocalIdentityMail, smtpIdentityMail } from './local-identity-mail.mjs';
import { writeSecrets } from './postgres-secrets.mjs';
import { readResourceNames } from './resource-names.mjs';
import { dumpContainerPostgres, copyContainerRecovery, verifyContainerRecovery, ownContainerBackup, copyOffsiteBackup } from './container-backup-transport.mjs';
import { identitySmtpFixture } from './test-fixtures/identity-smtp.mjs';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'noticeos-backup-transport-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const map = file => path.join(root, file);
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(map(file)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(map(file), typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  };
  for (const name of ['state', 'transport', 'staging', 'spokes', 'postgresSocket']) fs.mkdirSync(map(BACKUP_PATHS[name]), { recursive: true, mode: 0o700 });
  writeSecrets(map(BACKUP_PATHS.postgresSecrets), { port: 5910 });
  write(BACKUP_PATHS.profile, { format: 'noticeos-backup-worker-v1', retentionDays: 30 });
  write(BACKUP_PATHS.client, { format: 'noticeos-backup-client-v1', transportDir: BACKUP_PATHS.transport });
  write('/state/workers/ingest/.dev.secrets.json', { DATABASE_URL: 'postgresql://noticeos_app:synthetic@postgres:5432/noticeos', CREDENTIALS_KEY: 'synthetic-key', OPERATOR_TOKEN: 'synthetic-token' });
  write('/state/installation/beads.json', { version: 1, projects: [] });
  fs.mkdirSync(map('/state/.local/backups/.backup-owned'), { recursive: true, mode: 0o700 });
  const sync = { lstatSync: file => fs.lstatSync(map(file)), readFileSync: (file, ...args) => fs.readFileSync(map(file), ...args),
    realpathSync: file => fs.realpathSync(map(file)).slice(root.length), openSync: (file, flags) => fs.openSync(map(file), flags),
    fstatSync: fs.fstatSync, readSync: fs.readSync, closeSync: fs.closeSync };
  const io = Object.fromEntries(['mkdir', 'open', 'writeFile', 'readFile', 'readdir', 'lstat', 'chmod', 'chown'].map(name => [name, (file, ...args) => asyncFs[name](map(file), ...args)]));
  return { root, map, write, sync, io, output: '/state/.local/backups/.backup-owned/recovery' };
}

test('recovery custody keeps the bootstrap, credentials and declarations and rejects their rotation', async t => {
  const f = fixture(t); const options = { fs: f.io, fsSync: f.sync };
  const names = { rawSignalsBucket: 'fixture-legacy-raw-signals' };
  f.write('/state/installation/resource-names.json', names);
  const result = await copyContainerRecovery(f.output, options);
  const kept = fs.readdirSync(f.map(f.output));
  for (const name of ['bootstrap.json', 'worker-profile.json', 'beads.json', 'postgres', 'recovery.json', 'resource-names.json']) assert.ok(kept.includes(name), name);
  assert.equal(kept.includes('task-client.json') || kept.includes('task-host.json') || kept.includes('spokes'), false);
  assert.equal(result.files, Object.keys(JSON.parse(fs.readFileSync(f.map(path.join(f.output, 'recovery.json')), 'utf8')).files).length);
  assert.equal(fs.statSync(f.map(path.join(f.output, 'bootstrap.json'))).mode & 0o777, 0o600);
  assert.deepEqual(readResourceNames({ root: f.root, env: { NOTICEOS_INSTALLATION_DIR: f.map(f.output) } }), names);
  await verifyContainerRecovery(f.output, options);
  f.write('/state/installation/resource-names.json', { rawSignalsBucket: 'another-bucket' });
  await assert.rejects(verifyContainerRecovery(f.output, options), { message: 'resource-names.json: file changed during backup.' });
  f.write('/state/installation/resource-names.json', { rawSignalsBucket: 'Invalid name' });
  await assert.rejects(copyContainerRecovery(f.output + '-invalid-names', options), { message: 'resource-names.json: resource names are invalid.' });
  f.write('/state/installation/resource-names.json', names);
  f.write('/state/installation/beads.json', { version: 1, projects: [{ asset: 'changed' }] });
  await assert.rejects(verifyContainerRecovery(f.output, options), { message: 'beads.json: file changed during backup.' });
});

test('customer recovery keeps one validated relay file privately and notices changes before publication', async t => {
  const f = fixture(t);
  const options = { fs: f.io, fsSync: f.sync, customer: true };
  const runtime = '/state/installation/customer-runtime.json', relay = '/state/installation/relay.json';
  const configured = { format: 'noticeos-identity-smtp/1', url: 'smtps://relay.example.test:465',
    from: 'tower@example.test', username: 'relay', password: randomBytes(20).toString('base64url') };
  const bytes = JSON.stringify(configured, null, 2) + '\n';
  f.write(runtime, { format: 'noticeos-compose-customer/1', mailDelivery: 'relay.json' });
  f.write('/state/installation/other-relay.json', { ...configured, password: randomBytes(20).toString('base64url') });
  f.write(relay, bytes);
  await copyContainerRecovery(f.output, options);
  const name = 'identity-mail/relay.json';
  const copied = f.map(path.join(f.output, name));
  assert.equal(fs.statSync(copied).mode & 0o777, 0o600);
  assert.ok(fs.readFileSync(copied, 'utf8') === bytes, 'the private copy is byte-exact');
  const manifest = JSON.parse(fs.readFileSync(f.map(path.join(f.output, 'recovery.json')), 'utf8'));
  assert.deepEqual(manifest.files[name], { bytes: Buffer.byteLength(bytes), sha256: createHash('sha256').update(bytes).digest('hex') });
  assert.deepEqual(fs.readdirSync(path.dirname(copied)), ['relay.json']);
  await verifyContainerRecovery(f.output, options);
  const afterRollback = f.output + '-standalone';
  await copyContainerRecovery(afterRollback, { ...options, customer: false });
  assert.ok(fs.readFileSync(f.map(path.join(afterRollback, name)), 'utf8') === bytes, 'a later backup after rollback keeps the configured relay file');
  const foreign = { ...f.sync, fstatSync(fd) {
    const stat = fs.fstatSync(fd);
    stat.uid++;
    return stat;
  } };
  await assert.rejects(copyContainerRecovery(f.output + '-owner', { ...options, fsSync: foreign }), /identity-mail: the declared private relay file is unavailable/u);
  f.write(relay, { ...configured, password: randomBytes(20).toString('base64url') });
  await assert.rejects(verifyContainerRecovery(f.output, options), /identity-mail\/relay.json: file changed/u);
  fs.rmSync(f.map(relay));
  await assert.rejects(copyContainerRecovery(f.output + '-missing', options), /identity-mail: the declared private relay file is unavailable/u);
  f.write(runtime, { format: 'noticeos-compose-customer/1', mailDelivery: '../relay.json' });
  await assert.rejects(copyContainerRecovery(f.output + '-foreign', options), /identity-mail: the declared private relay file is unavailable/u);
});

test('the restored relay configuration still authenticates to the configured inbox', async t => {
  const f = fixture(t);
  const relay = await identitySmtpFixture(f.root);
  try {
    const mailDelivery = 'relay.json';
    f.write('/state/installation/customer-runtime.json', { format: 'noticeos-compose-customer/1', mailDelivery });
    f.write('/state/installation/relay.json', relay.declaration);
    await copyContainerRecovery(f.output, { fs: f.io, fsSync: f.sync, customer: true });
    const restore = f.map('/restore');
    fs.mkdirSync(restore, { mode: 0o700 });
    const plan = path.join(restore, 'customer-runtime.json');
    fs.copyFileSync(f.map(path.join(f.output, 'customer-runtime.json')), plan);
    fs.copyFileSync(f.map(path.join(f.output, 'identity-mail', mailDelivery)), path.join(restore, mailDelivery));
    const config = readLocalIdentityMail(JSON.parse(fs.readFileSync(plan, 'utf8')).mailDelivery, plan);
    const recipient = 'owner@example.test';
    await smtpIdentityMail(config, email => email === recipient, { launch: relay.launch })({ from: config.from, to: recipient,
      subject: 'Fixture recovery', text: 'Delivered after restore.' });
    assert.deepEqual(relay.recipients, [recipient]);
    assert.equal(relay.inbox[0]?.wire.split('\r\n\r\n')[1], 'Delivered after restore.');
  } finally { await relay.close(); }
});

test('task projects the Tower exported readable by others are kept, and only as a private copy', async t => {
  const f = fixture(t); const options = { fs: f.io, fsSync: f.sync };
  fs.chmodSync(f.map('/state/installation/beads.json'), 0o644);
  await copyContainerRecovery(f.output, options);
  assert.equal(fs.statSync(f.map(path.join(f.output, 'beads.json'))).mode & 0o777, 0o600);
  assert.equal(fs.statSync(f.map('/state/installation/beads.json')).mode & 0o777, 0o644);
  await verifyContainerRecovery(f.output, options);
});

test('a new standalone backup keeps prepared customer connections after rollback', async t => {
  const f = fixture(t); const options = { fs: f.io, fsSync: f.sync };
  const name = 'customer-runtime.json', file = `/state/installation/${name}`;
  await assert.rejects(copyContainerRecovery(f.output, { ...options, customer: true }), /customer-runtime\.json/u);
  f.write(file, { format: 'noticeos-compose-customer/1', identitySecret: 'synthetic-secret' });
  const afterRollback = f.output + '-standalone';
  await copyContainerRecovery(afterRollback, options);
  const recovered = f.map(path.join(afterRollback, name));
  assert.equal(fs.statSync(recovered).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(recovered), fs.readFileSync(f.map(file)));
  await verifyContainerRecovery(afterRollback, options);
  fs.rmSync(f.map(file));
  await assert.rejects(verifyContainerRecovery(afterRollback, options), /inventory does not match/u);
});

test('a refused recovery file names its entry and cause without leaking its contents or mount path', async t => {
  const f = fixture(t);
  const options = { fs: f.io, fsSync: f.sync };
  const file = '/run/backup-worker/host-backup.json';
  const source = f.map(file);
  f.write(file, 'synthetic-credential');
  const alias = f.map('/other-name');
  let attempt = 0;
  const assertRefused = reason => assert.rejects(copyContainerRecovery(`${f.output}-${++attempt}`, options), { message: `host-backup.json: ${reason}.` });
  fs.chmodSync(source, 0o644);
  await assertRefused('file grants access to other users');
  fs.chmodSync(source, 0o600);
  fs.linkSync(source, alias);
  await assertRefused('file has a hard link');
  fs.rmSync(alias);
  f.write(file, 'synthetic-credential'.repeat(4096));
  await assertRefused('file exceeds 64 KiB');
  fs.rmSync(source);
  fs.mkdirSync(source);
  await assertRefused('entry is not a regular file');
  fs.rmdirSync(source);
  fs.symlinkSync(f.map(BACKUP_PATHS.profile), source);
  await assertRefused('file is a symbolic link');
});

test('an installation that has exported no task projects still keeps a complete recovery set', async t => {
  const f = fixture(t); const options = { fs: f.io, fsSync: f.sync };
  fs.rmSync(f.map('/state/installation/beads.json'));
  await copyContainerRecovery(f.output, options);
  assert.equal(fs.existsSync(f.map(path.join(f.output, 'beads.json'))), false);
  await verifyContainerRecovery(f.output, options);
});

test('Postgres dump uses only the fixed private socket and does not inherit network or cloud authority', async t => {
  const f = fixture(t); const output = '/state/.local/backups/.backup-owned/noticeos-database.dump';
  const calls = [];
  await dumpContainerPostgres(output, { fs: f.io, fsSync: f.sync, env: { PATH: '/prepared/bin', DATABASE_URL: 'foreign', PGHOST: 'foreign', CLOUDFLARE_API_TOKEN: 'foreign' },
    run: async (command, args, options) => {
      calls.push({ command, args, options });
      await asyncFs.writeFile(f.map(output), 'PGDMPsynthetic-custom-archive');
      return { code: 0, stdout: '', stderr: '' };
    } });
  assert.equal(calls.length, 1); assert.equal(calls[0].command, 'pg_dump');
  assert.deepEqual(calls[0].args, ['--host=/postgres-socket', '--port=5432', '--username=postgres', '--dbname=noticeos', '--no-password', '--format=custom', `--file=${output}`]);
  for (const name of ['DATABASE_URL', 'PGHOST', 'CLOUDFLARE_API_TOKEN', 'DOCKER_HOST']) assert.equal(calls[0].options.env[name], undefined);
  await assert.rejects(dumpContainerPostgres('/other/noticeos.dump', { run: () => assert.fail('no command may run') }), /no complete backup/u);
});

test('the offsite copy creates and owns each entry itself, leaves out recovery and tolerates a sync client hard-linking files', async t => {
  const f = fixture(t);
  const source = '/state/.local/backups/2026-10-14', output = `${BACKUP_PATHS.offsite}/.backup-copy`;
  f.write(path.join(source, 'backup.json'), '{"complete":true}');
  f.write(path.join(source, 'r2/blobs/a'), 'blob-a');
  f.write(path.join(source, 'ntasks/recovery/kept'), 'nested name is not the recovery folder');
  f.write(path.join(source, 'recovery/bootstrap.json'), 'synthetic-secret');
  f.write(path.join(source, 'recovery/identity-mail/relay.json'), 'synthetic relay configuration');
  fs.mkdirSync(f.map(output), { recursive: true, mode: 0o755 });
  const ownership = { operatorUid: process.getuid(), operatorGid: process.getgid() };
  // Drive for Desktop hard-links each new file into its upload area.
  const uploads = f.map('/sync-client-uploads'); fs.mkdirSync(uploads);
  const io = { ...f.io, open: async (file, flags, mode) => {
    const handle = await f.io.open(file, flags, mode);
    if (flags & fs.constants.O_CREAT) fs.linkSync(f.map(file), path.join(uploads, String(fs.readdirSync(uploads).length)));
    return handle;
  } };
  await copyOffsiteBackup(source, output, ownership, { fs: io, omit: ['recovery'] });
  assert.equal(fs.existsSync(f.map(path.join(output, 'recovery'))), false);
  assert.equal(fs.readFileSync(f.map(path.join(output, 'r2/blobs/a')), 'utf8'), 'blob-a');
  assert.equal(fs.readFileSync(f.map(path.join(output, 'ntasks/recovery/kept')), 'utf8'), 'nested name is not the recovery folder');
  assert.equal(fs.statSync(f.map(path.join(output, 'r2/blobs/a'))).nlink, 2);
  for (const file of ['backup.json', 'r2/blobs/a']) assert.equal(fs.statSync(f.map(path.join(output, file))).mode & 0o777, 0o600);
  for (const folder of ['', 'r2', 'r2/blobs', 'ntasks/recovery']) assert.equal(fs.statSync(f.map(path.join(output, folder))).mode & 0o777, 0o700);

  const retry = `${source}-incomplete-4be8d33b-5b41-4f66-a034-4aa7eee12495`;
  const copied = `${BACKUP_PATHS.offsite}/.backup-retry`;
  fs.mkdirSync(f.map(copied));
  f.write(path.join(retry, 'backup.json'), '{"complete":false}');
  f.write(path.join(retry, 'recovery/bootstrap.json'), 'synthetic-secret');
  await copyOffsiteBackup(retry, copied, ownership, { fs: f.io, omit: ['recovery'] });
  assert.deepEqual(fs.readdirSync(f.map(copied)), ['backup.json']);
  const later = `${source}-191300`, handoff = `${BACKUP_PATHS.offsite}/.backup-later`;
  fs.mkdirSync(f.map(handoff));
  f.write(path.join(later, 'backup.json'), '{"complete":true}');
  await copyOffsiteBackup(later, handoff, ownership, { fs: f.io, omit: ['recovery'] });
  assert.deepEqual(fs.readdirSync(f.map(handoff)), ['backup.json']);
  for (const invalid of [`${source}-251300`, `${source}-1913`, later.replace('10-14', '02-31'), retry + '/nested', retry + 'a', retry.replace('10-14', '02-31'), retry.replace('4f66', 'fffz'), source + '/../2026-10-14']) {
    await assert.rejects(copyOffsiteBackup(invalid, copied, ownership, { fs: f.io }), /no complete backup/u);
  }

  fs.symlinkSync(f.map('/state/installation/beads.json'), f.map(path.join(source, 'alias')));
  const again = `${BACKUP_PATHS.offsite}/.backup-again`; fs.mkdirSync(f.map(again));
  await assert.rejects(copyOffsiteBackup(source, again, ownership, { fs: f.io }), /no complete backup/u);
  await assert.rejects(copyOffsiteBackup('/state/elsewhere', again, ownership, { fs: f.io }), /no complete backup/u);
  await assert.rejects(copyOffsiteBackup(source, '/backup-offsite/other', ownership, { fs: f.io }), /no complete backup/u);
});

test('publication assigns private files and directories to the declared restore identity and refuses aliases', async t => {
  const f = fixture(t); const output = '/state/.local/backups/.backup-owned';
  f.write(path.join(output, 'recovery/key'), 'synthetic-private');
  const ownership = { operatorUid: process.getuid(), operatorGid: process.getgid() };
  await ownContainerBackup(output, ownership, { fs: f.io });
  for (const file of [output, path.join(output, 'recovery')]) assert.equal(fs.statSync(f.map(file)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(f.map(path.join(output, 'recovery/key'))).mode & 0o777, 0o600);
  fs.symlinkSync(f.map('/state/installation/beads.json'), f.map(path.join(output, 'alias')));
  await assert.rejects(ownContainerBackup(output, ownership, { fs: f.io }), /no complete backup/u);
});

test('publication accepts a report file that an earlier set shares only when nothing about it must change', async t => {
  const f = fixture(t); const output = '/state/.local/backups/.backup-owned', earlier = '/state/.local/backups/2026-10-14';
  const ownership = { operatorUid: process.getuid(), operatorGid: process.getgid() };
  const name = 'report-files/blobs/a', shared = new Set([name]);
  f.write(path.join(earlier, name), 'blob-a');
  fs.mkdirSync(path.dirname(f.map(path.join(output, name))), { recursive: true });
  fs.linkSync(f.map(path.join(earlier, name)), f.map(path.join(output, name)));
  await ownContainerBackup(output, ownership, { fs: f.io, shared });
  assert.equal(fs.statSync(f.map(path.join(output, name))).nlink, 2);
  await assert.rejects(ownContainerBackup(output, ownership, { fs: f.io }), /no complete backup/u);
  fs.chmodSync(f.map(path.join(earlier, name)), 0o644);
  await assert.rejects(ownContainerBackup(output, ownership, { fs: f.io, shared }), /no complete backup/u);
  assert.equal(fs.statSync(f.map(path.join(earlier, name))).mode & 0o777, 0o644);
});
