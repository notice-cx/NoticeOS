// A port for code under test that takes its port number from its settings.
//
// A test that opens a server to find a free port, closes it and hands the
// number on can lose that port to any other process before the code under test
// binds it. Here the test only names a port: whatever this process listens on
// under that number gets a port the kernel picks as it binds, so there is no
// moment in which it can be taken. A listen on any other number is left alone.

import { Server } from 'node:net';

export interface KernelPort {
  /** Every server that listened on the named port, in order. `address()` has the port the kernel gave it. */
  readonly servers: readonly Server[];
  /** Put the ordinary `listen` back. */
  restore(): void;
}

/** From now until `restore()`, a listen on `named` in this process binds a port the kernel picks. */
export function kernelPort(named: number): KernelPort {
  const { listen } = Server.prototype;
  const servers: Server[] = [];
  Server.prototype.listen = function (this: Server, ...args: unknown[]) {
    if (args[0] !== named) return Reflect.apply(listen, this, args) as Server;
    this.once('listening', () => servers.push(this));
    return Reflect.apply(listen, this, [0, ...args.slice(1)]) as Server;
  };
  return { servers, restore() { Server.prototype.listen = listen; } };
}
