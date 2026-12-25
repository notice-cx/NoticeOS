// A fixture pool must be fully closed before its disposable cluster stops.
//
// pg's `Pool.end()` resolves once it has asked each client to end, before the
// clients' sockets have closed. Stopping the cluster in that gap sends each
// still-open client `terminating connection due to administrator command`,
// and the pool re-emits it as an error after the test has finished. The
// `end()` of a pool wrapped here waits for every client's `end` event.

/**
 * `pool`, whose `end()` resolves once its clients' sockets have closed. Wrap
 * a pool before it first connects, and await `end()` before stopping the cluster.
 * @template {import('node:events').EventEmitter & { end(): Promise<void> }} P
 * @param {P} pool
 * @returns {P}
 */
export function closingPool(pool) {
  const ended = [], end = pool.end.bind(pool);
  pool.on('connect', client => ended.push(new Promise(resolve => client.once('end', resolve))));
  pool.end = async () => { await end(); await Promise.all(ended); };
  return pool;
}

/**
 * Fixture pools whose errors are kept as evidence for the test to assert on.
 * `watch(pool, name)` registers a pool; `retire()` closes every one and waits
 * for their clients; `errors` lists what any of them reported.
 */
export function fixturePools() {
  const watched = [];
  /** @type {{ pool: string, pid?: number, code?: string, message: string }[]} */
  const errors = [];
  return {
    errors,
    /** @template {import('node:events').EventEmitter & { end(): Promise<void> }} P @param {P} pool @param {string} name @returns {P} */
    watch(pool, name) {
      watched.push(closingPool(pool));
      pool.on('error', (error, client) => { errors.push({ pool: name, pid: client?.processID, code: error.code, message: error.message }); });
      return pool;
    },
    retire: () => Promise.allSettled(watched.map(pool => pool.end())),
  };
}
