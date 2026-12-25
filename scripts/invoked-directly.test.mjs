import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const SHARED = 'invokedDirectly(process.argv[1], import.meta.url)';
/** Scripts that read the started file's name for another reason than to know they are it. */
const OTHER_USES = {
  'test-config-isolation.mts': 'names the test file it guards',
  'test-config-isolation.mjs': 'names the test file it guards',
  'tower-verify.mjs': 'is the first argument of a child it starts with -e',
};

/** The code lines of `source` that read process.argv[1] without the shared check. */
function ownChecks(source) {
  return source.split('\n').filter((line) => !/^\s*(?:\/\/|\/?\*)/u.test(line))
    .filter((line) => line.replaceAll(SHARED, '').includes('process.argv[1]'));
}

test('every script asks the shared check whether it was started directly', () => {
  assert.equal(ownChecks("if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();").length, 1);
  assert.equal(ownChecks('if (import.meta.url === `file://${process.argv[1]}`) main();').length, 1);
  assert.equal(ownChecks(`// process.argv[1]\nif (${SHARED}) main();`).length, 0);

  const files = readdirSync(SCRIPTS, { recursive: true }).filter((file) => /\.m[jt]s$/u.test(file) && !/\.(?:test|d)\.m[jt]s$/u.test(file)
    && !file.startsWith('test-fixtures') && file !== 'invoked-directly.mjs');
  const found = files.filter((file) => !OTHER_USES[file] && ownChecks(readFileSync(path.join(SCRIPTS, file), 'utf8')).length > 0);
  assert.deepEqual(found, [], `use \`${SHARED}\` from scripts/invoked-directly.mjs: a path through a symbolic link never equals the script's own path, so the command would do nothing and exit 0`);
});

test('a stack command started by a full path through a symbolic link runs', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nos-linked-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(path.dirname(SCRIPTS), path.join(dir, 'checkout'));
  for (const script of ['stack-deploy.mjs', 'stack-control.mjs', 'stack-development.mjs']) {
    const result = spawnSync(process.execPath, [path.join(dir, 'checkout', 'scripts', script), '--help'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^usage/iu, script);
  }
});
