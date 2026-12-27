// How many requests that sites send with their own tokens the customer server
// works on at once. Each one holds a database connection, and anyone can send
// one, so without a bound they could take the connections every page needs.
//
// Requests are grouped by who sent them: the workspace of a token this server
// issued, and one group for all others, made-up tokens included. A group gets
// only part of the places, so no number of made-up tokens keeps out a right one.

export const SITE_INTAKE_LIMITS = Object.freeze({
  /** At work at once, in all and for one group. */
  running: 8, runningPerGroup: 3,
  /** Waiting with their body already read, in all and for one group. */
  waiting: 128, waitingPerGroup: 64,
  waitMs: 5000, retryAfterSeconds: 5,
});

export function siteIntakeQueue(limits = SITE_INTAKE_LIMITS) {
  const running = new Map();
  /** In order of arrival. */
  const waiting = [];
  let total = 0;
  const free = group => total < limits.running && (running.get(group) ?? 0) < limits.runningPerGroup;
  const full = group => waiting.length >= limits.waiting
    || waiting.filter(entry => entry.group === group).length >= limits.waitingPerGroup;

  function start(group) {
    total += 1;
    running.set(group, (running.get(group) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      total -= 1;
      if (running.get(group) === 1) running.delete(group);
      else running.set(group, running.get(group) - 1);
      for (const entry of [...waiting]) if (free(entry.group)) entry.settle(start(entry.group));
    };
  }

  return Object.freeze({
    /** True when a request of this group would be turned away now, so its body need not be read. */
    full: group => !free(group) && full(group),
    /** Resolves to the function that ends the request's turn, or to null when it did not get one. */
    turn(group, signal) {
      if (signal.aborted) return Promise.resolve(null);
      if (free(group)) return Promise.resolve(start(group));
      if (full(group)) return Promise.resolve(null);
      return new Promise(resolve => {
        const entry = { group, settle(end) {
          waiting.splice(waiting.indexOf(entry), 1);
          clearTimeout(timer);
          signal.removeEventListener('abort', leave);
          resolve(end);
        } };
        const leave = () => entry.settle(null);
        const timer = setTimeout(leave, limits.waitMs);
        signal.addEventListener('abort', leave, { once: true });
        waiting.push(entry);
      });
    },
  });
}
