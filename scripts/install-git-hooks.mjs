#!/usr/bin/env node
// Install the repository's git hooks on `pnpm install`.
//
// The root `prepare` script runs this after every install. It points
// `core.hooksPath` at `.githooks/`, whose pre-commit runs the neutral-code
// gate on staged product files. No dependency: husky and friends do the same
// one line of git config with a package attached.
//
// It does nothing, and never fails the install, when:
//   - CI is set (CI runs the gate through `pnpm test:scripts`, not a hook);
//   - this is not a git work tree (a tarball or an exported copy);
//   - `.githooks/pre-commit` is missing from the checkout;
//   - `core.hooksPath` already names this repository's `.githooks`, relative or
//     as an absolute path;
//   - `core.hooksPath` points somewhere else (it says so, and leaves the
//     operator's own choice alone).
//
// `core.hooksPath` is repository config, so one install covers the main
// checkout and every `.claude/worktrees/*` worktree; the relative path resolves
// inside whichever work tree is committing. An absolute path to the main
// checkout's `.githooks` covers them too: the hook asks Git for the work tree
// it runs in, and gates that one.

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { invokedDirectly } from './invoked-directly.mjs';

export const HOOKS_DIR = '.githooks';

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { ok: !result.error && result.status === 0, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() };
}

/** Whether `configured` is the `.githooks` of the work tree `root` or of the
 * repository's main checkout, compared with links resolved. */
function namesOwnHooks(configured, root) {
  if (configured === HOOKS_DIR) return true;
  const real = (dir) => { try { return realpathSync(dir); } catch { return null; } };
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const own = [root, ...(common.ok && path.basename(common.stdout) === '.git' ? [path.dirname(common.stdout)] : [])]
    .map((checkout) => real(path.join(checkout, HOOKS_DIR)));
  const hooks = real(path.resolve(root, configured));
  return hooks !== null && own.includes(hooks) && existsSync(path.join(hooks, 'pre-commit'));
}

/** @returns {{ installed: boolean, reason: string }} */
export function installGitHooks({ cwd = process.cwd(), env = process.env, log = (line) => process.stdout.write(`${line}\n`) } = {}) {
  if (env.CI) return { installed: false, reason: 'CI' };
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.stdout) return { installed: false, reason: 'not a git work tree' };
  const root = top.stdout;
  if (!existsSync(path.join(root, HOOKS_DIR, 'pre-commit'))) {
    return { installed: false, reason: `${HOOKS_DIR}/pre-commit is missing` };
  }
  // `--type=path` expands a leading `~`, as Git does when it runs a hook.
  const current = git(root, ['config', '--type=path', '--get', 'core.hooksPath']).stdout;
  if (current && namesOwnHooks(current, root)) return { installed: true, reason: 'already installed' };
  if (current) {
    log(
      `git hooks: core.hooksPath is already "${current}", so ${HOOKS_DIR}/pre-commit (the neutral-code gate) is NOT installed. ` +
        `Run it from your hook, or: git config core.hooksPath ${HOOKS_DIR}`,
    );
    return { installed: false, reason: `core.hooksPath is ${current}` };
  }
  const set = git(root, ['config', 'core.hooksPath', HOOKS_DIR]);
  if (!set.ok) {
    log(`git hooks: could not set core.hooksPath (${set.stderr}); the neutral-code gate still runs in pnpm test:scripts.`);
    return { installed: false, reason: set.stderr };
  }
  log(`git hooks: installed ${HOOKS_DIR}/pre-commit (the neutral-code gate on staged product files).`);
  return { installed: true, reason: 'installed' };
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  try {
    installGitHooks();
  } catch (error) {
    process.stdout.write(`git hooks: not installed (${error?.message ?? error})\n`);
  }
}
