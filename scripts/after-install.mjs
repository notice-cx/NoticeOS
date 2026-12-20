#!/usr/bin/env node
// Remove broken shared pnpm package folders and install the repository's git hooks on `pnpm install`.
//
// The root `prepare` script runs this after every install. Neither step ever
// fails the install for its own errors. The install fails only when broken
// shared package folders were removed, so that the next install rebuilds them
// (scripts/pnpm-shared-packages.mjs).

import { installGitHooks } from './install-git-hooks.mjs';
import { invokedDirectly } from './invoked-directly.mjs';
import { repairSharedPackages } from './pnpm-shared-packages.mjs';

/** @returns {number} the exit code: 1 when shared package folders were removed. */
export function afterInstall({ root = process.cwd(), repair = repairSharedPackages, hooks = installGitHooks, log = (line) => process.stdout.write(`${line}\n`) } = {}) {
  let removed = 0;
  try {
    removed = repair({ root, log }).removed.length;
  } catch (error) {
    log(`shared packages: not checked (${error?.message ?? error})`);
  }
  try {
    hooks({ cwd: root, log });
  } catch (error) {
    log(`git hooks: not installed (${error?.message ?? error})`);
  }
  return removed ? 1 : 0;
}

if (invokedDirectly(process.argv[1], import.meta.url)) process.exitCode = afterInstall();
