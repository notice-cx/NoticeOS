import { cpSync } from 'node:fs';
import path from 'node:path';
import { buildCustomer } from '../local-customer.mjs';

/** Restarts in one fixture run the same code. Give each runtime its own
 * copy and keep the compiled files only until the fixture is removed. */
export function customerBuild(root) {
  const compiled = path.join(root, 'compiled-app');
  let ready;
  return async (state, out, options) => {
    if (options.sampleWorkspace) return buildCustomer(state, out, options);
    ready ??= buildCustomer(state, compiled, options);
    await ready;
    cpSync(compiled, out, { recursive: true, force: false, errorOnExist: true });
  };
}
