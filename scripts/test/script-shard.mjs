// CI only. Node's positional sharding moves every later test when a file is
// added. Keep each file on one runner, independent of the rest of the list.
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';

export const ROOT_TEST_OPTIONS = [
  '--import', './scripts/script-tests-setup.mjs',
  '--test-global-setup=./scripts/script-tests-global.mjs', '--test',
];

export function scriptShard(files, shard) {
  if (![1, 2, 3].includes(shard)) throw new RangeError('Expected script shard 1, 2 or 3.');
  return files.filter(file => {
    const hash = createHash('sha256').update(path.basename(file)).digest();
    return hash[0] % 3 === shard - 1;
  });
}

if (import.meta.main) {
  const files = scriptShard(process.argv.slice(3), Number(process.argv[2]));
  // With no file arguments Node would discover tests outside the root suite.
  if (!files.length) throw new Error('No root script tests selected.');
  // Start the larger integration files early so a long server test near
  // the end of the alphabet doesn't run alone after the other workers exit.
  const sizes = new Map(files.map(file => [file, statSync(file).size]));
  files.sort((a, b) => sizes.get(b) - sizes.get(a));
  process.execve(process.execPath, [process.execPath, ...ROOT_TEST_OPTIONS, ...files], process.env);
}
