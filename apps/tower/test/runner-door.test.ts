// @vitest-environment node
// The LAN boundary, at the unit level. One workerd runtime serves both
// Workers, so the ingest has no listener of its own and the Tower's listener
// is on the LAN. What keeps the ingest's unauthenticated scheduled trigger off
// the LAN is the loopback door plus the guard below, and every way a LAN
// request could try to look like a door request has a case here.

import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net, { type AddressInfo } from "node:net";
import { createServer, type ViteDevServer } from "vite";
import { kernelPort, type KernelPort } from "../../../scripts/test-kernel-port.mts";
import { createTestViteServer } from "../../../scripts/test-vite-server.mts";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DOOR_HOST,
  DEFAULT_DOOR_PORT,
  doorHostFromEnv,
  doorPortFromEnv,
  ingestDoor,
  runnerGuard,
  serveDoorRequest,
  scheduledReloads,
} from "../vite/runner-door";
import {
  RUNNER_DOOR_HEADER,
  RUNNER_DOOR_HEADER_VALUE,
  RUNNER_INGEST_PREFIX,
  RUNNER_SCHEDULED_PATH,
  isLoopbackAddress,
  runnerDoorTarget,
  runnerTarget,
} from "../shared/runner-lane";

type FakeReq = {
  url: string;
  headers: Record<string, string | undefined>;
  rawHeaders: string[];
  socket?: { remoteAddress?: string };
};

/**
 * A fake request carries both header representations, because the real one
 * does and only one of them is the wire: the Cloudflare plugin builds the
 * Worker's `Request` from `rawHeaders`, so a guard that edited only the map
 * would stamp nothing the Worker could see and strip nothing an attacker sent.
 */
function req(url: string, headers: Record<string, string> = {}, remoteAddress = "127.0.0.1"): FakeReq {
  const rawHeaders: string[] = [];
  for (const [name, value] of Object.entries(headers)) rawHeaders.push(name, value);
  return { url, headers: { ...headers }, rawHeaders, socket: { remoteAddress } };
}

/** What the Cloudflare plugin will actually send to workerd: `rawHeaders`,
 * read as pairs. Assertions go through this, never through `req.headers`. */
function wireHeader(r: FakeReq, name: string): string | undefined {
  for (let i = 0; i < r.rawHeaders.length; i += 2) {
    if (r.rawHeaders[i]?.toLowerCase() === name) return r.rawHeaders[i + 1];
  }
  return undefined;
}

function res() {
  return {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: "",
    ended: false,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    end(chunk?: string) {
      this.body = chunk ?? "";
      this.ended = true;
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// The guard on the shared middleware stack.
// ─────────────────────────────────────────────────────────────────────────────

describe("the runner guard", () => {
  it("lets every non-runner path through untouched", () => {
    const guard = runnerGuard();
    const next = vi.fn();
    const r = req("/api/wall");
    guard(r as unknown as IncomingMessage, res() as unknown as ServerResponse, next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("refuses a runner path that did not arrive on the loopback door", () => {
    const guard = runnerGuard();
    const next = vi.fn();
    const response = res();
    guard(
      req(`${RUNNER_SCHEDULED_PATH}?cron=*/15 * * * *`) as unknown as IncomingMessage,
      response as unknown as ServerResponse,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.body)).toEqual({ error: "runner_lane_loopback_only" });
  });

  // The Cloudflare plugin serves /cdn-cgi/handler/* unconditionally and the
  // Tower binds the LAN, so the guard refuses every trigger path outright.
  // Door requests never present these paths: the door rewrites them first.
  it("refuses the plugin's trigger paths from anywhere — the door rewrites, so these are always foreign", () => {
    const guard = runnerGuard();
    for (const path of ["/cdn-cgi/handler/scheduled?cron=* * * * *", "/cdn-cgi/handler/email", "/cdn-cgi/mf/scheduled"]) {
      const next = vi.fn();
      const response = res();
      guard(req(path, {}, "192.168.2.44") as unknown as IncomingMessage, response as unknown as ServerResponse, next);
      expect(next).not.toHaveBeenCalled();
      expect(response.statusCode).toBe(403);
      expect(JSON.parse(response.body)).toEqual({ error: "runner_lane_loopback_only" });
    }
  });

  // A LAN client may send the header, so the header is deleted from every
  // request before the door mark is consulted.
  it("strips a forged door header off a LAN request — from the wire, not just the map", () => {
    const guard = runnerGuard();
    const next = vi.fn();
    const r = req(RUNNER_SCHEDULED_PATH, { [RUNNER_DOOR_HEADER]: RUNNER_DOOR_HEADER_VALUE }, "192.168.2.44");
    const response = res();
    guard(r as unknown as IncomingMessage, response as unknown as ServerResponse, next);
    expect(next).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(403);
    expect(r.headers[RUNNER_DOOR_HEADER]).toBeUndefined();
    expect(wireHeader(r, RUNNER_DOOR_HEADER)).toBeUndefined();
  });

  it("strips a forged header sent under a different casing", () => {
    const guard = runnerGuard();
    const next = vi.fn();
    const r = req(RUNNER_SCHEDULED_PATH, {}, "192.168.2.44");
    // Node lowercases `headers` but leaves `rawHeaders` exactly as sent, so a
    // capitalised forgery is only visible on the wire.
    r.rawHeaders.push("X-NoticeOS-Runner-Door", "1");
    guard(r as unknown as IncomingMessage, res() as unknown as ServerResponse, next);
    expect(wireHeader(r, RUNNER_DOOR_HEADER)).toBeUndefined();
  });

  it("stamps the door mark ON THE WIRE for a request the door itself created", () => {
    const guard = runnerGuard();
    const next = vi.fn();
    const r = req("/anything");
    const response = res();

    // Through the door first: that is the only way the mark is set.
    serveDoorRequest(
      r as unknown as IncomingMessage,
      response as unknown as ServerResponse,
      (inner) => guard(inner, response as unknown as ServerResponse, next),
    );

    expect(next).toHaveBeenCalledOnce();
    expect(r.headers[RUNNER_DOOR_HEADER]).toBe(RUNNER_DOOR_HEADER_VALUE);
    // The plugin reads `rawHeaders`, so a mark that exists only in the map is no mark.
    expect(wireHeader(r, RUNNER_DOOR_HEADER)).toBe(RUNNER_DOOR_HEADER_VALUE);
  });

  it("re-stamps rather than trusts: a door request carrying junk still ends up canonical", () => {
    const guard = runnerGuard();
    const next = vi.fn();
    const r = req("/healthz", { [RUNNER_DOOR_HEADER]: "not-the-value" });
    const response = res();
    serveDoorRequest(
      r as unknown as IncomingMessage,
      response as unknown as ServerResponse,
      (inner) => guard(inner, response as unknown as ServerResponse, next),
    );
    expect(next).toHaveBeenCalledOnce();
    expect(r.headers[RUNNER_DOOR_HEADER]).toBe(RUNNER_DOOR_HEADER_VALUE);
    // Exactly one, and it is ours: a stale pair left beside the canonical one
    // would leave the Worker reading a comma-joined value.
    expect(r.rawHeaders.filter((h) => h.toLowerCase() === RUNNER_DOOR_HEADER)).toHaveLength(1);
    expect(wireHeader(r, RUNNER_DOOR_HEADER)).toBe(RUNNER_DOOR_HEADER_VALUE);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The door itself.
// ─────────────────────────────────────────────────────────────────────────────

describe("the ingest door", () => {
  it("refuses a non-loopback peer even though the bind address already should have", () => {
    const response = res();
    const forwarded = vi.fn();
    serveDoorRequest(
      req("/healthz", {}, "192.168.2.44") as unknown as IncomingMessage,
      response as unknown as ServerResponse,
      forwarded,
    );
    expect(forwarded).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(403);
  });

  it("rewrites a cron fire to the Tower's scheduled lane, query intact", () => {
    const r = req("/cdn-cgi/handler/scheduled?cron=%2A%2F15%20%2A%20%2A%20%2A%20%2A");
    serveDoorRequest(r as unknown as IncomingMessage, res() as unknown as ServerResponse, () => {});
    expect(r.url).toBe(`${RUNNER_SCHEDULED_PATH}?cron=%2A%2F15%20%2A%20%2A%20%2A%20%2A`);
  });

  it("proxies ordinary ingest paths verbatim", () => {
    const r = req("/api/pulse");
    serveDoorRequest(r as unknown as IncomingMessage, res() as unknown as ServerResponse, () => {});
    expect(r.url).toBe(`${RUNNER_INGEST_PREFIX}/api/pulse`);
  });

  it("keeps native D1 backup requests on the authenticated Tower receiver", () => {
    const url = "/api/backup/cloudflare-d1?view=artifact&runId=fixture";
    const r = req(url);
    serveDoorRequest(r as unknown as IncomingMessage, res() as unknown as ServerResponse, () => {});
    expect(r.url).toBe(url);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Path vocabulary: the sentences `scripts/os-up.mjs`, `scripts/pulse-relay.mjs`
// and workers/ingest/README.md speak.
// ─────────────────────────────────────────────────────────────────────────────

describe("door path rewriting", () => {
  it.each([
    ["/cdn-cgi/handler/scheduled?cron=0+*+*+*+*", `${RUNNER_SCHEDULED_PATH}?cron=0+*+*+*+*`],
    ["/cdn-cgi/mf/scheduled?cron=0+*+*+*+*", `${RUNNER_SCHEDULED_PATH}?cron=0+*+*+*+*`],
    ["/__scheduled?cron=0+*+*+*+*", `${RUNNER_SCHEDULED_PATH}?cron=0+*+*+*+*`],
    ["/healthz", `${RUNNER_INGEST_PREFIX}/healthz`],
    ["/api/task-snapshot", `${RUNNER_INGEST_PREFIX}/api/task-snapshot`],
    ["/api/pulse", `${RUNNER_INGEST_PREFIX}/api/pulse`],
    ["/api/codebase-report", `${RUNNER_INGEST_PREFIX}/api/codebase-report`],
    ["/api/backup/cloudflare-d1", "/api/backup/cloudflare-d1"],
    ["/api/backup/cloudflare-d1?view=artifact", "/api/backup/cloudflare-d1?view=artifact"],
    ["/api/backup/cloudflare-d1/other", `${RUNNER_INGEST_PREFIX}/api/backup/cloudflare-d1/other`],
    ["/api/serp-panel-landings?asset=nom", `${RUNNER_INGEST_PREFIX}/api/serp-panel-landings?asset=nom`],
    // The door is the ingest's address, not a second front door for the
    // Tower: `/` gets the ingest's own 404, never the SPA.
    ["/", `${RUNNER_INGEST_PREFIX}/`],
    // A path that is already a runner path is left alone: prefixing it again
    // would ask the ingest for `/api/runner/scheduled` and get its 404.
    [RUNNER_SCHEDULED_PATH, RUNNER_SCHEDULED_PATH],
    [`${RUNNER_SCHEDULED_PATH}?cron=0+*+*+*+*`, `${RUNNER_SCHEDULED_PATH}?cron=0+*+*+*+*`],
    [`${RUNNER_INGEST_PREFIX}/healthz`, `${RUNNER_INGEST_PREFIX}/healthz`],
  ])("maps %s to %s", (from, to) => {
    expect(runnerDoorTarget(from)).toBe(to);
  });
});

describe("runner target parsing", () => {
  it("reads the scheduled lane", () => {
    expect(runnerTarget(RUNNER_SCHEDULED_PATH)).toEqual({ kind: "scheduled" });
  });

  it("reads a proxied ingest path back out", () => {
    expect(runnerTarget(`${RUNNER_INGEST_PREFIX}/api/pulse`)).toEqual({
      kind: "ingest",
      path: "/api/pulse",
    });
  });

  it("refuses a runner path that is neither", () => {
    expect(runnerTarget("/api/runner/")).toBeNull();
    expect(runnerTarget("/api/runner/whatever")).toBeNull();
    expect(runnerTarget("/api/runner/ingestible")).toBeNull();
  });
});

describe("loopback recognition", () => {
  it.each(["127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1", "::FFFF:127.0.0.1"])(
    "%s is loopback",
    (address) => {
      expect(isLoopbackAddress(address)).toBe(true);
    },
  );

  it.each(["192.168.2.44", "10.0.0.1", "::ffff:192.168.2.44", "fe80::1%en0", "", undefined])(
    "%s is not loopback",
    (address) => {
      expect(isLoopbackAddress(address)).toBe(false);
    },
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// The port is the runner's config, passed in.
// ─────────────────────────────────────────────────────────────────────────────

describe("door address resolution", () => {
  it("falls back to the pinned defaults for a bare `pnpm dev`", () => {
    expect(doorPortFromEnv({})).toBe(DEFAULT_DOOR_PORT);
    expect(doorHostFromEnv({})).toBe(DEFAULT_DOOR_HOST);
  });

  it("takes what the runner passes", () => {
    expect(doorPortFromEnv({ OS_UP_INGEST_DOOR_PORT: "9999" })).toBe(9999);
    expect(doorHostFromEnv({ OS_UP_INGEST_DOOR_HOST: "127.0.0.2" })).toBe("127.0.0.2");
  });

  it("refuses a port that is not one, rather than silently binding the default", () => {
    expect(() => doorPortFromEnv({ OS_UP_INGEST_DOOR_PORT: "nope" })).toThrow(/TCP port/);
    expect(() => doorPortFromEnv({ OS_UP_INGEST_DOOR_PORT: "70000" })).toThrow(/TCP port/);
  });
});

describe("the door's bind", () => {
  /** A port something else is listening on, and the way to stop that. */
  async function heldPort(): Promise<{ port: number; release: () => Promise<void> }> {
    const holder = net.createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const { port } = holder.address() as AddressInfo;
    return { port, release: () => new Promise((resolve) => holder.close(() => resolve())) };
  }

  /** The plugin's door on `port`, beside a dev server with no listener of its own. */
  function openDoor(port: number) {
    vi.stubEnv("OS_UP_INGEST_DOOR_HOST", "127.0.0.1");
    vi.stubEnv("OS_UP_INGEST_DOOR_PORT", String(port));
    const logged = { info: [] as string[], error: [] as string[] };
    let exit!: (code: number | string | null | undefined) => void;
    const exited = new Promise<number | string | null | undefined>((resolve) => { exit = resolve; });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code) => {
      exit(code);
      return undefined as never;
    }) as typeof process.exit);
    const before = process.listeners("exit");
    const server = {
      middlewares: Object.assign(() => undefined, { use: () => undefined }),
      config: { logger: { info: (line: string) => logged.info.push(line), error: (line: string) => logged.error.push(line) } },
      httpServer: null,
      restart: async () => {},
      close: async () => {},
    };
    (ingestDoor().configureServer as unknown as (s: typeof server) => void)(server);
    const closers = process.listeners("exit").filter((listener) => !before.includes(listener));
    const close = () => {
      for (const listener of closers) {
        process.removeListener("exit", listener);
        (listener as () => void)();
      }
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    };
    return { logged, exited, exitSpy, close };
  }

  it("binds on its one retry when the port frees in time", async () => {
    const held = await heldPort();
    const door = openDoor(held.port);
    let freed: KernelPort | undefined;
    try {
      // After the first bind has failed and before the retry, 300 ms on, a
      // listen on the port succeeds. The holder keeps the port itself, so no
      // other process can take it in between.
      await new Promise((resolve) => setTimeout(resolve, 100));
      freed = kernelPort(held.port);
      await vi.waitFor(() => expect(door.logged.info.join("\n")).toContain(`127.0.0.1:${held.port}`), { timeout: 3_000 });
      expect(door.exitSpy).not.toHaveBeenCalled();
    } finally {
      freed?.restore();
      door.close();
      await held.release();
    }
  });

  it("exits 1 when the port is still taken after the retry", async () => {
    const held = await heldPort();
    const door = openDoor(held.port);
    try {
      await expect(door.exited).resolves.toBe(1);
      expect(door.logged.error.join("\n")).toContain(`cannot listen on 127.0.0.1:${held.port} (EADDRINUSE)`);
      expect(door.exitSpy).toHaveBeenCalledTimes(1);
    } finally {
      door.close();
      await held.release();
    }
  });
});

describe("scheduled requests during server reloads", () => {
  it.each(["restart", "close"] as const)("marks an in-flight request before %s tears down the runtime", async (action) => {
    let finish!: () => void;
    const teardown = () => new Promise<void>(resolve => { finish = resolve; });
    const server = { restart: vi.fn(teardown), close: vi.fn(teardown) };
    const middleware = scheduledReloads(server);
    const door = http.createServer((request, response) => {
      middleware(request, response, () => {});
    });
    door.listen(0, "127.0.0.1");
    await once(door, "listening");
    try {
      const arrived = once(door, "request");
      const firing = fetch(`http://127.0.0.1:${(door.address() as AddressInfo).port}${RUNNER_SCHEDULED_PATH}`);
      await arrived;
      const stopping = server[action]();
      const response = await firing;
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "runtime_reloading" });
      // A request arriving during teardown must not enter the old runtime.
      expect((await fetch(`http://127.0.0.1:${(door.address() as AddressInfo).port}${RUNNER_SCHEDULED_PATH}`)).status).toBe(503);
      finish();
      await stopping;
    } finally {
      door.closeAllConnections();
      await new Promise<void>(resolve => door.close(() => resolve()));
    }
  });

  it("does not keep skipping jobs after an unsuccessful restart attempt", async () => {
    const server = { restart: async () => { throw new Error("invalid fixture config"); }, close: async () => {} };
    const middleware = scheduledReloads(server);
    await expect(server.restart()).rejects.toThrow("invalid fixture config");
    const next = vi.fn();
    middleware(req(RUNNER_SCHEDULED_PATH) as IncomingMessage, Object.assign(new EventEmitter(), res()) as unknown as ServerResponse, next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("leaves ordinary responses and completed failures alone", async () => {
    const server = { restart: async () => {}, close: async () => {} };
    const middleware = scheduledReloads(server);
    const next = vi.fn();
    middleware(req("/api/wall") as IncomingMessage, res() as unknown as ServerResponse, next);
    expect(next).toHaveBeenCalledOnce();
    const response = Object.assign(new EventEmitter(), res());
    middleware(req(RUNNER_SCHEDULED_PATH) as IncomingMessage, response as unknown as ServerResponse, () => {
      response.statusCode = 500;
      response.end("failure");
      response.emit("close");
    });
    await server.restart();
    expect(response.statusCode).toBe(500);
    expect(response.body).toBe("failure");
  });

  it.each(["restart", "close"] as const)("handles a real Vite %s before tearing down the door", async (action) => {
    const root = await mkdtemp(path.join(tmpdir(), "scheduled-reload-"));
    const doorPort = 6960;
    const { servers: doors, restore } = kernelPort(doorPort);
    vi.stubEnv("OS_UP_INGEST_DOOR_HOST", "127.0.0.1");
    vi.stubEnv("OS_UP_INGEST_DOOR_PORT", String(doorPort));
    let arrived!: () => void;
    const pending = new Promise<void>(resolve => { arrived = resolve; });
    let first = true;
    let server: ViteDevServer | undefined;
    try {
      server = await createTestViteServer(createServer, {
        configFile: false, root, logLevel: "silent", server: { port: 0, host: "127.0.0.1" },
        plugins: [ingestDoor(), { name: "synthetic-scheduled-job", configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            if (!request.url?.startsWith(RUNNER_SCHEDULED_PATH)) return next();
            if (first) { first = false; arrived(); return; }
            response.setHeader("content-type", "application/json");
            response.end(JSON.stringify({ outcome: "ran", detail: "fixture completed" }));
          });
        } }],
      }, { pages: false });
      await server.listen();
      const fire = () => fetch(`http://127.0.0.1:${(doors.at(-1)?.address() as AddressInfo).port}/cdn-cgi/handler/scheduled?cron=*%20*%20*%20*%20*`);
      const firing = fire();
      await pending;
      const stopping = server[action]();
      const response = await firing;
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "runtime_reloading" });
      await stopping;
      expect(doors[0]?.listening).toBe(false);
      if (action === "restart") {
        expect(doors).toHaveLength(2);
        const next = await fire();
        expect(next.status).toBe(200);
        expect(await next.json()).toEqual({ outcome: "ran", detail: "fixture completed" });
      }
    } finally {
      await server?.close();
      restore();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
