import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RESERVED_ADDRESSES, customerAddress } from './identity-protocol.mjs';
import { REPO_ROOT } from './test-config-isolation.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';

const SCRIPT = path.join(REPO_ROOT, 'deploy/cloud/inventory.sh');
const READS = [/^version /u, /^compose version /u, /^info /u, /^ps /u, /^inspect /u, /^image inspect /u, /^stats --no-stream /u, /^system df\b/u,
  /^exec -u postgres -e PGOPTIONS=-c default_transaction_read_only=on [^;]* psql .* -c SELECT /u];

/** Answers the script's Docker calls and keeps each one it made. */
function fakeDocker(root, slugs) {
  const bin = path.join(root, 'bin');
  const calls = path.join(root, 'calls');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> '${calls}'
case "$*" in
  ps*service=postgres*) echo example-postgres-1;;
  ps*) echo example-noticeos-1;;
  *'SELECT slug FROM'*) printf '%s\\n' ${slugs.join(' ')};;
  exec*) echo 1;;
esac
`, { mode: 0o755 });
  return { bin, calls: () => readFileSync(calls, 'utf8').trim().split('\n') };
}

const run = (bin, args) => spawnSync('sh', ['-s', '--', ...args], { input: readFileSync(SCRIPT), encoding: 'utf8',
  env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: path.dirname(bin) } });

test('the server inventory lists a container without a health check and counts one it cannot read', () => {
  const root = testFixtureRoot('n-inventory-');
  try {
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    // Docker answers a template that reads published ports from the raw record,
    // where a part the container lacks is an error when named and empty through `index`.
    writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
case "$*" in
  'ps -a --format {{.Names}}') printf '%s\\n' example-app-1 example-redirect-1 example-gone-1;;
  inspect*example-app-1) echo '/example-app-1, running (healthy)';;
  inspect*.State.Health*example-redirect-1) echo 'map has no entry for key "Health"' >&2; exit 1;;
  inspect*example-redirect-1) echo '/example-redirect-1, running';;
  inspect*example-gone-1) echo 'no such object' >&2; exit 1;;
esac
`, { mode: 0o755 });
    const result = run(bin, ['server']);
    assert.equal(result.status, 0, result.stderr);
    const containers = /\nContainers\n([\s\S]*?)\nPorts already in use/u.exec(result.stdout)[1];
    assert.equal(containers, '  example-app-1, running (healthy)\n  example-redirect-1, running\n  NOT READ: container example-gone-1\n');
    const unread = result.stdout.match(/NOT READ/gu).length;
    assert.match(result.stdout, new RegExp(`could not be read: ${unread}\n`, 'u'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the move inventory only reads, keeps secrets out and judges each saved address as the app does', () => {
  const root = testFixtureRoot('n-inventory-');
  try {
    const folder = path.join(root, 'installation');
    const set = path.join(folder, 'state/.local/backups/2026-01-02');
    mkdirSync(path.join(set, 'recovery'), { recursive: true });
    mkdirSync(path.join(folder, 'state/.local/backups/2026-01-03'));
    mkdirSync(path.join(folder, 'backup/profile'), { recursive: true });
    writeFileSync(path.join(folder, 'installation.env'), 'COMPOSE_PROJECT_NAME="example"\nTOWER_ALLOWED_HOSTS="secret-host.example.com"\n');
    writeFileSync(path.join(folder, 'backup/profile/host-backup.json'), JSON.stringify({ offsiteBackupDir: '/secret-folder', retention: { daily: 2, weekly: 1 } }));
    writeFileSync(path.join(set, 'backup.json'), JSON.stringify({ startedAt: '2026-01-02T03:00:00.000Z', complete: true, reportFiles: { files: 7 } }, null, 2));
    writeFileSync(path.join(set, 'noticeos-database.dump'), 'x'.repeat(1234));
    writeFileSync(path.join(set, 'recovery/bootstrap.json'), '{"CREDENTIALS_KEY":"secret-key"}');
    const docker = fakeDocker(root, ['main', 'demo', 'acme-sites', '-acme', ...RESERVED_ADDRESSES]);

    const installation = run(docker.bin, ['installation', folder]);
    assert.equal(installation.status, 0, installation.stderr);
    assert.doesNotMatch(installation.stdout, /secret-/u);
    assert.match(installation.stdout, /Dated backups kept +2, 1 of them complete\n/u);
    assert.match(installation.stdout, /Newest complete backup +2026-01-02\n/u);
    assert.match(installation.stdout, /database copy \(P\) +1234 /u);
    assert.match(installation.stdout, /daily:2,weekly:1\n/u);
    const verdicts = [...installation.stdout.matchAll(/Saved address: (\S+) +(usable|not usable)/gu)];
    assert.equal(verdicts.length, 4 + RESERVED_ADDRESSES.size);
    for (const [, slug, verdict] of verdicts) assert.equal(verdict === 'usable', customerAddress(slug), slug);

    for (const args of [['server'], ['tables', folder]]) {
      const result = run(docker.bin, args);
      assert.equal(result.status, 0, result.stderr);
    }
    for (const call of docker.calls()) assert.ok(READS.some(read => read.test(`${call} `)), `Not a known read: ${call}`);
    assert.equal(run(docker.bin, ['installation', path.join(root, 'missing')]).status, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
