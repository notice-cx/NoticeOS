// Operator-only entry for the first start of a new synthetic installation.
// There is no parameter for an existing host, schema or application login.
import { randomBytes, randomUUID } from 'node:crypto';
import { chownSync, chmodSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { checkedSession } from './postgres-dev.mjs';
import { EMPTY_INSTALLATION_SQL } from './postgres-empty.mjs';
import { applyMigrations, frozenMigrationProblems, readMigrations, ROLES } from './postgres-migrate.mjs';
import { scramVerifier } from './postgres-scram.mjs';
import { seedFreshPreview } from './provision-cloud-demo.mjs';

const secret = () => randomBytes(32).toString('hex');
const empty = dir => readdirSync(dir).length === 0;
const exclusive = { flag: 'wx', mode: 0o600 };

function prepare() {
  if (!empty('/setup') || !empty('/access')) throw new Error();
  // Only postgres and the one-shot initializer receive this volume.
  writeFileSync('/setup/password', secret(), { flag: 'wx', mode: 0o444 });
  chownSync('/access', 1000, 1000);
  chmodSync('/access', 0o700);
}

function initialize() {
  if (!empty('/access')) throw new Error();
  const session = checkedSession({ host: 'postgres', dbname: 'noticeos', port: '5432', user: 'postgres', sslmode: 'disable' },
    { where: 'new synthetic installation', password: readFileSync('/setup/password', 'utf8') });
  const dir = 'db/postgres/migrations';
  const marker = readFileSync('db/postgres/frozen-migrations.sha256', 'utf8');
  const count = readMigrations(dir).length;
  if (frozenMigrationProblems(marker, { dir }).length || marker.trim().split('\n').length !== count
    || session.script(EMPTY_INSTALLATION_SQL)[0]?.empty !== 't'
    || session.sql(`SELECT 1 FROM pg_roles WHERE rolname IN (${ROLES.map(role => `'${role}'`).join(',')})`).length
    || session.text('SHOW server_version_num').trim().slice(0, 2) !== '18') throw new Error();
  if (applyMigrations(session, { dir }).applied.length !== count) throw new Error();
  const demoWorkspaceId = randomUUID();
  seedFreshPreview(session, demoWorkspaceId);
  function login(role) {
    const password = secret();
    session.run(`ALTER ROLE ${role} LOGIN PASSWORD '${scramVerifier(password)}'`);
    return `postgresql://${role}:${password}@postgres:5432/noticeos`;
  }
  const access = { demoWorkspaceId, connectionString: login('noticeos_app'),
    identityDatabase: login('noticeos_identity'), identitySecret: secret() };
  writeFileSync('/access/preview.json', JSON.stringify(access), exclusive);
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw new Error();
    if (process.argv[2] === 'prepare') prepare();
    else if (process.argv[2] === 'initialize') initialize();
    else throw new Error();
    console.log('Preview setup step completed.');
  } catch {
    console.error('Preview setup refused. Preserve the volumes for inspection.');
    process.exitCode = 1;
  }
}
