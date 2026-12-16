import { cpSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildCustomer } from '../local-customer.mjs';
import { WORKER_BUNDLES } from '../script-tests-global.mjs';

/** Test files run in separate processes. Only the process that creates the
 * staging directory builds, and readers see the complete app in one rename. */
async function compiledApp(state, root) {
  const bundles = process.env[WORKER_BUNDLES];
  const parent = realpathSync(bundles || root);
  const compiled = path.join(parent, 'compiled-app');
  const staging = path.join(parent, 'compiling-app');
  const deadline = Date.now() + 90_000;
  while (!existsSync(compiled)) {
    try {
      mkdirSync(staging);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error('Timed out waiting for the shared customer test build.');
      await delay(100);
      continue;
    }
    try {
      // Another process may have finished between the first check and mkdir.
      if (!existsSync(compiled)) {
        const app = path.join(staging, 'app');
        await buildCustomer(state, app);
        renameSync(app, compiled);
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  return compiled;
}

/** Share only the standard hosted build within this run. Every runtime gets
 * its own files, including when a fixture restarts after changing its state. */
export function customerBuild(root) {
  let ready;
  return async (state, out, options = {}) => {
    if (options.sampleWorkspace || options.developmentRelease !== undefined || options.signal) {
      return buildCustomer(state, out, options);
    }
    ready ??= compiledApp(state, root);
    cpSync(await ready, out, { recursive: true, force: false, errorOnExist: true });
  };
}
