// GitHub reads through the `gh` login on this machine, for the maintainers' reports.
import { spawn } from 'node:child_process';

/** Run `gh` and return what it prints. */
export function gh(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => reject(error.code === 'ENOENT'
      ? new Error('GitHub\'s command-line tool is missing. Install it from https://cli.github.com, then run `gh auth login`.') : error));
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out).toString('utf8'));
      else reject(new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${Buffer.concat(err).toString('utf8').trim() || `exit ${code}`}`));
    });
  });
}

/** `items` mapped through `read`, at most `limit` at a time, in order. */
export async function pooled(items, read, limit = 12) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await read(items[index]);
    }
  }));
  return results;
}

/** The value after `--name`, as a whole number of days from 1 to 90. */
export function daysOption(argv, fallback) {
  const at = argv.indexOf('--days');
  if (at < 0) return fallback;
  const days = Number(argv[at + 1]);
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('--days takes a whole number from 1 to 90.');
  return days;
}
