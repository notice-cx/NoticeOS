import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { installGitHooks } from './install-git-hooks.mjs';

// The installer and the fixture read the temporary repository's settings, none of this machine's.
Object.assign(process.env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' });
function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function repository(t) {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nos-hooks-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'checkout');
  mkdirSync(path.join(root, '.githooks'), { recursive: true });
  writeFileSync(path.join(root, '.githooks', 'pre-commit'), '#!/bin/sh\n', { mode: 0o755 });
  git(root, 'init', '--quiet');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=dev@example.com', 'commit', '--quiet', '--no-verify', '-m', 'first');
  return { base, root };
}

/** Run the installer with `configured` as core.hooksPath; what it answered, said and left configured. */
function install(cwd, configured) {
  if (configured) git(cwd, 'config', 'core.hooksPath', configured);
  const said = [];
  const result = installGitHooks({ cwd, env: {}, log: (line) => said.push(line) });
  return { installed: result.installed, said, left: git(cwd, 'config', '--get', 'core.hooksPath') };
}

test('the repository\'s own hooks folder is recognized by its relative and its absolute path', (t) => {
  const { base, root } = repository(t);
  const first = install(root);
  assert.deepEqual([first.installed, first.left, first.said.length], [true, '.githooks', 1]);

  const linked = path.join(base, 'linked');
  symlinkSync(root, linked);
  for (const configured of ['.githooks', './.githooks/', path.join(root, '.githooks'), path.join(linked, '.githooks')]) {
    assert.deepEqual(install(root, configured), { installed: true, said: [], left: configured }, configured);
  }

  // A worktree shares the setting, and the main checkout's hook gates its commits.
  const worktree = path.join(base, 'worktree');
  git(root, 'worktree', 'add', '--quiet', '-b', 'topic', worktree);
  const absolute = path.join(root, '.githooks');
  assert.deepEqual(install(worktree, absolute), { installed: true, said: [], left: absolute });
});

test('another hooks folder is left alone, with the warning', (t) => {
  const { base, root } = repository(t);
  const other = path.join(base, 'other', '.githooks');
  mkdirSync(other, { recursive: true });
  writeFileSync(path.join(other, 'pre-commit'), '#!/bin/sh\n', { mode: 0o755 });
  for (const configured of [other, path.join(base, 'missing')]) {
    const result = install(root, configured);
    assert.deepEqual([result.installed, result.left], [false, configured]);
    assert.match(result.said.join('\n'), /is NOT installed/u);
  }
});
