import { randomInt } from 'node:crypto';
import net from 'node:net';
import { MANAGED_START_PORTS } from '../start-postgres.mjs';

/** Away from the default ephemeral ports, which connections and other test
 * servers take at any time: a fixture reuses its port after a shutdown. */
const randomPort = () => randomInt(20_000, 30_000);

/** The first of three free ports in a row: the HTTP port, the ingest door a
 * home installation opens beside it, and the database. */
export async function availableCustomerPort({ pick = randomPort } = {}) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const reservations = [];
    const bind = async port => {
      const server = net.createServer();
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      reservations.push(server);
    };
    try {
      const candidate = pick();
      const ports = [candidate, candidate + 1, candidate + 2];
      if (ports.some(port => MANAGED_START_PORTS.includes(port))) continue;
      for (const port of ports) await bind(port);
      return candidate;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    } finally {
      await Promise.all(reservations.map(server => new Promise(resolve => server.close(resolve))));
    }
  }
  throw new Error('Could not reserve three ports in a row for the local customer fixture.');
}

/** Run `start` on an available port. Another process can take the port before
 * `start` binds it; a start that says so (EADDRINUSE) gets another one. */
export async function startOnAvailablePort(start, options) {
  let taken;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await start(await availableCustomerPort(options));
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      taken = error;
    }
  }
  throw taken;
}
