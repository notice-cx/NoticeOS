// A fixture pool must be fully closed before its disposable cluster stops.
//
// pg's `Pool.end()` resolves once it has asked each client to end, before the
// clients' sockets have closed. Stopping the cluster in that gap sends each
// still-open client `terminating connection due to administrator command`,
// and the pool re-emits it as an error after the test has finished. A pool
// watched here records its errors instead, and its retirement waits for every
// client's `end` event.

/**
 * Watch `pool` from before it first connects. Await the answered function in
 * teardown before stopping the cluster.
 * @param {import('node:events').EventEmitter & { end(): Promise<void> }} pool
 * @returns {() => Promise<void>}
 */
export function poolRetirement(pool) {
  const ended = [];
  pool.on('connect', client => ended.push(new Promise(resolve => client.once('end', resolve))));
  return async () => { await pool.end(); await Promise.all(ended); };
}

/**
 * Fixture pools whose errors are kept as evidence for the test to assert on.
 * `watch(pool, name)` registers a pool; `retire()` closes every one and waits
 * for their clients; `errors` lists what any of them reported.
 */
export function fixturePools() {
  const retirements = [];
  /** @type {{ pool: string, pid?: number, code?: string, message: string }[]} */
  const errors = [];
  return {
    errors,
    /** @template {import('node:events').EventEmitter & { end(): Promise<void> }} P @param {P} pool @param {string} name @returns {P} */
    watch(pool, name) {
      retirements.push(poolRetirement(pool));
      pool.on('error', (error, client) => { errors.push({ pool: name, pid: client?.processID, code: error.code, message: error.message }); });
      return pool;
    },
    retire: () => Promise.allSettled(retirements.map(retire => retire())),
  };
}
