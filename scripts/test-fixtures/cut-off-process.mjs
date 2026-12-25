// A process that a test ends the way a crash does: at once, without a chance to clean up.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Run `source` in its own process, until it prints a line of JSON. The source
 * is a module that imports as if it were in the repository's folder and finds
 * `input` as JSON in `process.argv[1]`. `kill` resolves once the process is gone.
 */
export async function runUntilKilled(t, source, input) {
  // It ends by itself if this test never gets to it.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `setTimeout(() => process.exit(1), 60_000);${source}`, JSON.stringify(input)],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = once(child, 'close');
  const kill = async () => { child.kill('SIGKILL'); await ended; };
  t.after(kill);
  const [line] = await Promise.race([once(createInterface({ input: child.stdout }), 'line'),
    ended.then(() => { throw new Error('The process ended before it said that it was ready.'); })]);
  return { said: JSON.parse(line), kill };
}
