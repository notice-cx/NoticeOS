// @vitest-environment node
//
// The time limits of `startDoorFixture`, with a small program in place of the
// dev server. runner-door-e2e.test.ts starts the real one.

import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { doorStartLimit, startDoorFixture, type DoorAttempt } from "./helpers/runner-door-fixture";

/** Binds the door port as the dev server does: ready, or a collision and exit code 1. */
const QUICK_CHILD = `
import net from "node:net";
process.on("message", () => process.exit(0));
net.createServer()
  .once("error", () => process.send({ type: "collision" }, () => process.exit(1)))
  .listen(Number(process.env.OS_UP_INGEST_DOOR_PORT), "127.0.0.1", () => {
    process.send({ type: "ready", towerPort: Number(process.env.NOTICEOS_TEST_TOWER_PORT) });
  });
`;
/** Starts, is never ready, and ends when asked to. */
const HANGING_CHILD = `process.on("message", () => process.exit(0));`;

let root: string;
let attempts: DoorAttempt[];

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "door-fixture-"));
  attempts = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function program(source: string): Promise<string> {
  const file = path.join(root, "child.mjs");
  await fs.writeFile(file, source);
  return file;
}

it("gives the start after a port collision its full time", async () => {
  const now = Date.now.bind(Date);
  let used = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now() + used);
  const holder = net.createServer();
  try {
    const fixture = await startDoorFixture({
      env: process.env, root, attempts, child: await program(QUICK_CHILD),
      beforeAttempt: async (port, index) => {
        if (index === 0) await new Promise<void>((resolve, reject) => { holder.once("error", reject).listen(port, "127.0.0.1", resolve); });
        // The clock says that the first start took ten minutes.
        else used = 600_000;
      },
    });
    await fixture.close();
  } finally {
    await new Promise<void>(resolve => { holder.close(() => resolve()); });
  }
  expect(attempts.map(attempt => attempt.collision)).toEqual([true, false]);
  expect(attempts.every(attempt => attempt.closed && attempt.removed)).toBe(true);
}, doorStartLimit(2));

it("ends a start that hangs, says so, and does not try again", async () => {
  await expect(startDoorFixture({ env: process.env, root, attempts, child: await program(HANGING_CHILD), startMs: 500 }))
    .rejects.toThrow("door fixture start 1 of 3 timed out after 0.5 s");
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({ collision: false, closed: true, removed: true });
}, doorStartLimit(1));
