import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { HOSTED_DEMO_ASSETS } from '../demo-scenario.mjs';
import { applyDemoNtasksProvision, createDemoTaskGateway, createDemoTaskService, demoNtasks,
  demoNtasksProvisionRequest, demoNtasksWorker } from '../demo-ntasks.mjs';
import { demoNtasksSeed } from '../demo-ntasks-seed.mjs';
import { v4Miniflare } from '../miniflare-v4.mjs';

const run = promisify(execFile);
const workerRequire = createRequire(new URL('../../workers/ingest/package.json', import.meta.url));
const { Miniflare, Log } = v4Miniflare(createRequire(workerRequire.resolve('wrangler/package.json')));

// Each rehearsal gets an independent worker and database, never the viewer's
// task history. Only the server uses the simulator credential.
export function scenarioForDemo() {
  // The presenter's task boards start empty, with only the public products.
  const createdAt = new Date().toISOString();
  const assets = HOSTED_DEMO_ASSETS.map(({ id, name, prefix }) => ({ id, name, prefix, createdAt }));
  const taskProjects = assets.map(({ id, prefix }) => ({ asset: id, prefix }));
  return { manifest: { workspaceId: randomUUID(), taskProjects }, assets, tasks: [] };
}

export async function openWorkspace(root, tools, scenario) {
  const { workspaceId } = scenario.manifest;
  const file = name => join(root, name);
  const migrate = (...args) => run(process.execPath, [join(tools, 'tools/migrate/src/cli.ts'), ...args],
    { cwd: root, timeout: 8000, killSignal: 'SIGKILL', env: { PATH: process.env.PATH, HOME: root, TMPDIR: root } });
  writeFileSync(file('request.json'), JSON.stringify(demoNtasksProvisionRequest(scenario)));
  await migrate('provision', '--from', file('request.json'), '--out', file('provision.json'));
  const provision = JSON.parse(readFileSync(file('provision.json'), 'utf8'));
  const seed = demoNtasksSeed(scenario);
  writeFileSync(file('seed.json'), JSON.stringify(seed));
  writeFileSync(file('seed.token'), provision.tokens.seed + '\n', { mode: 0o600 });
  await migrate('seed', '--from', file('seed.json'), '--out', file('backup.json'));
  const worker = new Miniflare({
    ...demoNtasksWorker({ bundleRoot: join(tools, 'dist'), authSecret: randomBytes(32).toString('hex'), workspaceId }),
    host: '127.0.0.1', port: 0, cf: false, resourcePersistencePath: file('store'),
    log: new Log(0), telemetry: { enabled: false }, handleStructuredLogs: () => {},
  });
  try {
    const origin = (await worker.ready).origin;
    await applyDemoNtasksProvision(await worker.getD1Database('DB'), provision);
    await migrate('load', '--api', origin, '--token-file', file('seed.token'), '--from', file('backup.json'));
    const tasks = createDemoTaskService({ ntasks: demoNtasks({ origin, workspaceId, token: provision.tokens.demo }) });
    const projects = new Map(seed.projects.map(p => [p.prefix, p.id]));
    const viewer = createDemoTaskGateway({ workspaceId, ntasks: demoNtasks({ origin, workspaceId }) });
    const agent = 'notice';
    return {
      read(id) {
        const url = new URL('/api/tasks/' + encodeURIComponent(id), origin);
        url.searchParams.set('project', projects.get(id.split('-')[0]));
        return viewer(new Request(url));
      },
      async start(prefix, title, description, acceptance) {
        const project = projects.get(prefix);
        const [existing] = await tasks.labelled(project, 'presenter');
        if (existing?.status === 'in_progress' && existing.assignee === tasks.actor(agent)) return existing.id;
        const id = existing?.id ?? await tasks.create(project, { title, description, acceptance, labels: ['presenter'] }, prefix);
        await tasks.claim(id, agent);
        return id;
      },
      async record(id, text, done = false) {
        const project = projects.get(id.split('-')[0]);
        const history = await tasks.comments(project, id);
        if (!history.some(c => c.text === text)) await tasks.comment(id, text, agent);
        if (done) await tasks.close(id, text, agent);
      },
      close: () => worker.dispose(),
    };
  } catch (error) {
    await worker.dispose();
    throw error;
  }
}
