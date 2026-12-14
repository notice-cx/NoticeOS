// Start one fresh hosted Notice instance with two customer fixtures and
// a demo workspace. The presenter link is local authority, not a public URL.
import { mkdtempSync, realpathSync, existsSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { findPostgres } from '../postgres-tools.mjs';
import { startPlan } from '../start.mjs';
import { openDevelopmentStart } from '../start-development.mjs';
import { startLocalCustomer } from '../local-customer.mjs';
import { localModel } from './agent.mjs';
import { openRehearsal } from './gateway.mjs';

const { values } = parseArgs({ options: {
  port: { type: 'string', default: '6860' }, model: { type: 'string' },
  check: { type: 'boolean' }, models: { type: 'string' }, link: { type: 'string' },
} });
const tools = resolve(process.env.NOTICEOS_NTASKS_ROOT ?? '');
if (!process.env.NOTICEOS_NTASKS_ROOT || !existsSync(join(tools, 'dist/index.js'))) {
  throw new Error('Set NOTICEOS_NTASKS_ROOT to the pinned demo Ntasks build.');
}
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1024 || port > 65533) throw new Error('Choose a local port from 1024 to 65533.');
process.umask(0o077);
const root = mkdtempSync(join(realpathSync(tmpdir()), 'notice-show-'));
const home = join(root, 'home');
mkdirSync(home);
const plan = startPlan({ dir: home, port });
const origin = new URL(plan.url).origin;
let db, app, agent, demo, closing;
let starting = true;
const stop = new AbortController();
for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(signal, () => {
  stop.abort();
  if (!starting) void close();
});
async function close() {
  if (closing) return;
  closing = true;
  try {
    try { await app?.close(); }
    finally { await demo?.close(); }
  } finally {
    agent?.close();
    db?.close();
    if (!existsSync(join(home, '.local/customer-postgres/data/postmaster.pid'))) rmSync(root, { recursive: true, force: true });
  }
}
try {
  console.log('Preparing a disposable hosted Notice instance…');
  const pg = findPostgres();
  if (pg?.major !== 18) throw new Error('PostgreSQL 18 is required.');
  db = openDevelopmentStart(plan, { profile: 'hosted', tools: { ...pg, ipcrm: null, ipcs: null } });
  agent = await localModel(root, values.models && resolve(values.models), values.model);
  stop.signal.throwIfAborted();
  demo = await openRehearsal({ db, root, tools, agent, origin });
  stop.signal.throwIfAborted();
  app = await startLocalCustomer(plan, db, { demo });
  stop.signal.throwIfAborted();
  const link = origin + '/demo/present#key=' + demo.key;
  console.log('Read-only workspace  ' + origin + '/demo');
  if (values.check) {
    const { checkWorkspace } = await import('./rehearse.mjs');
    await checkWorkspace(link, db.cluster, app);
    await close();
  } else {
    if (values.link) writeFileSync(resolve(values.link), link, { mode: 0o600, flag: 'wx' });
    else {
      const file = join(root, 'presenter.url');
      writeFileSync(file, link + '\n', { mode: 0o600, flag: 'wx' });
      console.log('Your private presenter link is in ' + file);
    }
    console.log('Local model · ' + (agent?.name ?? 'not available'));
    console.log('Keep this window open. Press Control+C to stop.');
    starting = false;
  }
} catch (error) {
  console.error('Demo stopped.', String(error.message).split('\n')[0].replace(/(postgresql:|secret|password|token).*/iu, '[private]').slice(0,200));
  await close();
  process.exitCode = 1;
}
