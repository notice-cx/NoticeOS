import assert from 'node:assert/strict';
import test from 'node:test';
import { checkLauncher, customerSourceRevision, runLiveCustomer } from './customer-development.mjs';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('the live build notices checkout edits and ignores installed and generated runtime state', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'noticeos-source-watch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['apps/tower/src', 'workers/ingest', 'packages', 'scripts', 'config', 'docs', 'apps/tower/node_modules', '.local']) {
    mkdirSync(path.join(root, name), { recursive: true });
  }
  const save = (name, text) => writeFileSync(path.join(root, name), text);
  const source = 'apps/tower/src/fixture.ts';
  const cache = new Map();
  save(source, "import '../../../scripts/fixture'; export const version = 1;");
  save('scripts/fixture.ts', "import './shared.mjs';");
  save('scripts/shared.mjs', 'export const shared = 1;');
  const before = customerSourceRevision(root, cache);
  save('apps/tower/node_modules/hidden.js', 'not an input');
  save('.local/private.json', '{"fixture":true}');
  save('docs/guide.md', 'Updated documentation');
  save('scripts/host-only.mjs', 'export const host = true;');
  utimesSync(path.join(root, source), 1, 1);
  assert.equal(customerSourceRevision(root, cache), before);
  save('scripts/shared.mjs', 'export const shared = 2;');
  const after = customerSourceRevision(root, cache);
  assert.notEqual(after, before);
  save(source, "import '../../../scripts/fixture'; export const version = 2;");
  assert.notEqual(customerSourceRevision(root, cache), after);
});

test('a source refresh keeps the last active app on broken edits and opens only one runtime at a time', async () => {
  const events = [];
  const stopping = Promise.withResolvers();
  const changes = ['compile-error', 'startup-error', 'published'];
  let revision = 'initial', active;
  const status = await runLiveCustomer({
    sourceRevision: () => revision,
    async build(_state, current) {
      events.push(`build ${current} while ${active ?? 'stopped'}`);
      if (current === 'compile-error') throw new Error('Synthetic source error.');
      return { artifact: current, dispose: () => events.push(`discard ${current}`) };
    },
    async launch(artifact) {
      assert.equal(active, undefined);
      events.push(`start ${artifact}`);
      if (artifact === 'startup-error') throw new Error('Synthetic startup error.');
      active = artifact;
      return { async close() { events.push(`close ${active}`); active = undefined; } };
    },
    async check() {},
    async wait() {
      if (changes.length > 0) revision = changes.shift();
      else stopping.resolve();
    },
    stop: stopping.promise,
    out: { write() {} },
  });
  assert.equal(status, 0);
  assert.equal(active, undefined);
  assert.deepEqual(events, [
    'build initial while stopped', 'start initial',
    'build compile-error while initial',
    'build startup-error while initial', 'close initial', 'start startup-error', 'start initial', 'discard startup-error',
    'build published while initial', 'close initial', 'start published', 'discard initial', 'close published', 'discard published',
  ]);
});

/** The files a customer start and the live build read, copied so a test can break them. */
function disposableCheckout(t) {
  const source = path.resolve(import.meta.dirname, '..');
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'notice-live-checkout-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const generated = new Set(['node_modules', 'dist', 'coverage', 'test', 'e2e', '.wrangler']);
  for (const name of ['package.json', 'config', 'packages', 'deploy/compose', 'scripts', 'db', 'apps/tower/shared', 'workers/ingest/src']) {
    cpSync(path.join(source, name), path.join(root, name), { recursive: true, filter: file => !generated.has(path.basename(file)) });
  }
  for (const name of ['', 'apps/tower', 'workers/ingest', 'packages/contract', 'packages/mediavine', 'packages/postgres']) {
    const modules = path.join(source, name, 'node_modules');
    if (existsSync(modules)) symlinkSync(modules, path.join(root, name, 'node_modules'));
  }
  return root;
}

test('an edit the Tower would open but a restart could not load is named, and the last app stays', async t => {
  const root = disposableCheckout(t);
  const shared = path.join(root, 'apps/tower/shared/app-release.ts');
  const launcher = path.join(root, 'scripts/local-customer.mjs');
  const original = { shared: readFileSync(shared, 'utf8'), launcher: readFileSync(launcher, 'utf8') };
  writeFileSync(path.join(root, 'apps/tower/shared/live-edit.ts'), "export const liveEdit = 'fixture';\n");
  const edits = [
    // Vite finds the file without its extension; Node does not.
    async () => {
      writeFileSync(shared, `import { liveEdit } from './live-edit';\nexport const edited = liveEdit;\n${original.shared}`);
      const { build } = await import(pathToFileURL(createRequire(path.join(root, 'apps/tower/package.json')).resolve('vite')).href);
      const [bundle] = [await build({ root, configFile: false, logLevel: 'silent', build: { write: false, lib: { entry: shared, formats: ['es'] } } })].flat();
      assert.match(bundle.output[0].code, /fixture/u);
    },
    async () => writeFileSync(shared, `import { liveEdit } from './live-edit.ts';\nexport const edited = liveEdit;\n${original.shared}`),
    // The open Tower never loads this file, so nothing but the message would show it.
    async () => writeFileSync(launcher, `${original.launcher}\nimport './absent.mjs';\n`),
    async () => writeFileSync(launcher, original.launcher),
  ];
  const events = [];
  const stopping = Promise.withResolvers();
  await runLiveCustomer({
    root,
    async build() {
      const artifact = readFileSync(shared, 'utf8') === original.shared ? 'original' : 'edited';
      events.push(`build ${artifact}`);
      return { artifact, dispose() {} };
    },
    async launch(artifact) { events.push(`start ${artifact}`); return { async close() { events.push(`close ${artifact}`); } }; },
    async wait() { if (edits.length > 0) await edits.shift()(); else stopping.resolve(); },
    stop: stopping.promise,
    out: { write: text => events.push(text.trimEnd()) },
  });
  assert.deepEqual(events, [
    'build original', 'start original',
    "Notice cannot start again from this checkout. Cannot find module 'apps/tower/shared/live-edit' imported from apps/tower/shared/app-release.ts. The previous app is still serving.",
    'Notice can start from this checkout again.', 'build edited', 'close original', 'start edited',
    "Notice cannot start again from this checkout. Cannot find module 'scripts/absent.mjs' imported from scripts/local-customer.mjs. The previous app is still serving.",
    'Notice can start from this checkout again.',
    'close edited',
  ]);
  await checkLauncher(root);
  writeFileSync(shared, `export enum Unsupported { One }\n${original.shared}`);
  await assert.rejects(checkLauncher(root), { message: /^Notice cannot start again from this checkout\. apps\/tower\/shared\/app-release\.ts:1: ./u });
});
