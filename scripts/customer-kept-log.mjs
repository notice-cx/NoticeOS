import { appendFileSync, renameSync, statSync } from 'node:fs';

// Two files of this size hold about a month of six sites' job lines.
const KEPT_LOG_BYTES = 5 * 1024 * 1024;

/** Copies what the app prints into `file`, which stays in the installation's
 * folder when an update replaces the container and its log. A full file becomes
 * `file`.1, in place of the one before it. A disk that refuses the copy never
 * stops the app: the container log still has every line, and says so once. */
export function keepLog(file, { limit = KEPT_LOG_BYTES, warn = text => process.stderr.write(text) } = {}) {
  let size, refused = false;
  return chunk => {
    try {
      size ??= statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      if (size > 0 && size + chunk.length > limit) {
        renameSync(file, `${file}.1`);
        size = 0;
      }
      appendFileSync(file, chunk, { mode: 0o600 });
      size += chunk.length;
      refused = false;
    } catch {
      size = undefined;
      if (!refused) warn('The app log could not be saved in the installation folder. New lines are only in the container log.\n');
      refused = true;
    }
  };
}

/** Prints a Worker thread's output as the thread would have, and keeps each
 * piece. The thread must be started with `stdout` and `stderr` on. */
export function relayOutput(thread, keep, { out = process.stdout, err = process.stderr } = {}) {
  for (const [from, to] of [[thread.stdout, out], [thread.stderr, err]]) {
    from.on('data', chunk => { to.write(chunk); keep(chunk); });
  }
}
