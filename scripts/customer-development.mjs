import { createHash } from 'node:crypto';
import { constants, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { ContainerRefusal, developmentDependencies } from '../deploy/compose/development.mjs';
import { readDemoArtifact } from './hosted-demo-server.mjs';
import { buildCustomer } from './local-customer.mjs';
import { runCommand } from './run-command.mjs';

const sourceDirectories = ['apps/tower', 'workers/ingest', 'packages', 'config'];
const launcherDirectories = ['deploy/compose', 'scripts'];
const sourceFiles = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json'];
const ignored = new Set(['node_modules', 'dist', 'coverage', 'artifacts', 'test-results', 'playwright-report', 'test', 'tests', 'e2e', 'test-fixtures']);
const code = /\.(?:[cm]?[jt]sx?)$/u;
const extensions = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json', '.css'];
const sourceExtensions = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'], '.jsx': ['.tsx'] };
const importPath = /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"](\.[^'"]+)['"]/gu;

// Poll because host edits on a VM mount need not emit inotify events. Metadata
// avoids rereading unchanged files, while identical bytes keep one revision.
export function customerSourceRevision(root, cache = new Map(), directories = sourceDirectories) {
  const hash = createHash('sha256');
  const seen = new Set();
  const scripts = new Set();
  const file = relative => {
    if (seen.has(relative)) return true;
    const absolute = path.join(root, relative);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat?.isFile()) return false;
    const signature = JSON.stringify([stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
    let entry = cache.get(relative);
    if (entry?.signature !== signature) {
      const bytes = readFileSync(absolute, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
      const imports = code.test(relative) ? Array.from(bytes.toString('utf8').matchAll(importPath), ([, name]) =>
        path.posix.normalize(path.posix.join(path.posix.dirname(relative), name.split('?')[0]))) : [];
      entry = { signature, digest: createHash('sha256').update(bytes).digest('hex'), imports };
      cache.set(relative, entry);
    }
    seen.add(relative);
    hash.update(JSON.stringify([relative, entry.digest]));
    for (const imported of entry.imports) {
      if (imported.startsWith('scripts/')) scripts.add(imported);
    }
    return true;
  };
  function walk(relative) {
    const entries = readdirSync(path.join(root, relative), { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || ignored.has(entry.name) || /\.(?:test|spec)\./u.test(entry.name)) continue;
      const name = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(name);
      else if (entry.isFile() && (!entry.name.endsWith('.md') || name.startsWith('apps/tower/public/'))) file(name);
    }
  }
  for (const relative of sourceFiles) file(relative);
  for (const relative of directories) walk(relative);
  for (const relative of scripts) {
    if (file(relative)) continue;
    const extension = path.posix.extname(relative);
    for (const source of sourceExtensions[extension] ?? []) file(relative.slice(0, -extension.length) + source);
    // Vite and esbuild can select different extensions from the same import.
    for (const suffix of extensions) {
      file(relative + suffix);
      file(`${relative}/index${suffix}`);
    }
  }
  if (lstatSync(path.join(root, 'patches'), { throwIfNoEntry: false })?.isDirectory()) walk('patches');
  for (const relative of cache.keys()) if (!seen.has(relative)) cache.delete(relative);
  return hash.digest('hex');
}

export function prepareLiveCustomerArtifact(state, release, signal) {
  developmentDependencies({ metadataFile: '/dependency-image.json' });
  const deadline = AbortSignal.timeout(100_000);
  return createArtifact(state, release, signal ? AbortSignal.any([signal, deadline]) : deadline);
}

async function createArtifact(state, release, signal) {
  const folder = mkdtempSync(path.join(realpathSync(state), 'customer-build-'));
  const artifact = path.join(folder, 'app');
  const dispose = () => rmSync(folder, { recursive: true, force: true });
  try {
    await buildCustomer(folder, artifact, { signal, developmentRelease: release });
    readDemoArtifact(artifact);
    return { artifact, dispose };
  } catch (error) { dispose(); throw error; }
}

/** Load the files a restart loads, in a new Node process. Vite finds an import
 * written without its extension and Node does not, and this process keeps the
 * copies it started with, so an edit can open in the Tower and still stop the
 * next start. Refuses with the file and the reason. */
export async function checkLauncher(root) {
  const entry = 'deploy/compose/customer-entry.mjs';
  const files = ['deploy/compose/entrypoint.mjs', ...Array.from(
    readFileSync(path.join(root, entry), 'utf8').matchAll(/await import\('(\.[^']+)'\)/gu),
    ([, name]) => path.posix.join(path.posix.dirname(entry), name))];
  const loaded = await runCommand(process.execPath, ['--input-type=module', '--eval',
    'for (const file of process.argv.slice(1)) await import(file);',
    ...new Set(files.map(file => pathToFileURL(path.join(root, file)).href))],
  { cwd: root, env: { PATH: process.env.PATH }, timeoutMs: 60_000 });
  if (loaded.code === 0) return;
  // Node prints where it stopped, the source line, then the error.
  const lines = loaded.stderr.split('\n');
  const problem = lines.map(line => /^\w*Error(?: \[\w+\])?: (.+)$/u.exec(line)?.[1]).find(Boolean)
    ?? (loaded.timedOut ? 'Node was still loading it after 60 seconds' : 'Node could not load it');
  const place = lines.map(line => /^(?:file:\/\/)?(\/.+:\d+)$/u.exec(line)?.[1]).find(Boolean);
  throw new ContainerRefusal(`Notice cannot start again from this checkout. ${place ? `${place}: ` : ''}${problem}.`.replaceAll(`${root}/`, ''));
}

/** Compile against the mounted source while the prior runtime owns the stores.
 * Only one runtime can hold the archive handles and the scheduler lease. */
export async function runLiveCustomer({ root, state, launch, stop,
  sourceRevision = customerSourceRevision, build = prepareLiveCustomerArtifact, check = checkLauncher,
  wait = (signal, editing) => delay(editing ? 2500 : 10_000, undefined, { signal }), out = process.stderr,
}) {
  const shutdown = new AbortController();
  const { signal } = shutdown;
  void stop.then(() => shutdown.abort());
  let active;
  let loaded;
  let attempted;
  let built;
  let blocked = false;
  let editedAt = 0;
  const cache = new Map();
  const launcherCache = new Map();
  const revisionOf = (...input) => {
    try { return sourceRevision(root, ...input); }
    catch (error) { if (!['ENOENT', 'ELOOP'].includes(error.code)) throw error; }
  };
  const revisionOfSource = () => revisionOf(cache);
  const start = async version => { active = await launch(version.artifact); };
  const close = async () => {
    const app = active;
    active = undefined;
    await app?.close();
  };
  try {
    while (!signal.aborted) {
      const revision = revisionOfSource();
      const edit = `${revision} ${revisionOf(launcherCache, launcherDirectories)}`;
      if (revision && edit !== attempted) {
        attempted = edit;
        editedAt = Date.now();
        let candidate;
        try {
          // The first build runs in the process that just loaded the launcher.
          if (loaded) await check(root).catch(error => { blocked = true; throw error; });
          if (blocked) out.write('Notice can start from this checkout again.\n');
          blocked = false;
          if (revision !== built) {
            built = revision;
            candidate = await build(state, revision, signal);
          }
        } catch (error) {
          if (signal.aborted) break;
          if (!loaded) throw error;
          out.write(`${error instanceof ContainerRefusal ? error.message : 'Notice could not build the checkout.'} The previous app is still serving.\n`);
        }
        if (candidate) {
          try {
            if (!signal.aborted && revision === revisionOfSource()) {
              await close();
              if (signal.aborted) break;
              try {
                await start(candidate);
                loaded?.dispose();
                loaded = candidate;
              } catch (error) {
                if (!loaded || signal.aborted) throw error;
                out.write('Notice could not start the checkout build. Reopening the previous app.\n');
                await start(loaded);
              }
            }
          } finally { if (loaded !== candidate) candidate.dispose(); }
        }
      }
      if (!signal.aborted) await wait(signal, Date.now() - editedAt < 30_000)
        .catch(error => { if (!signal.aborted || error.name !== 'AbortError') throw error; });
    }
    return 0;
  } finally {
    await close();
    loaded?.dispose();
  }
}
