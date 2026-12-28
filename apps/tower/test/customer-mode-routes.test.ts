// @vitest-environment node
// Customer mode serves a fixed list of addresses and refuses the rest, so a
// standalone feature can go missing from it without any error. These tests
// find every address the standalone app answers in its source, and hold each
// to what customer-mode-routes.ts says customer mode does with it.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { withWorkspaceEntry, WorkspaceEntryDependencies } from "../../../scripts/workspace-entry.mts";
import worker, { type TowerEnv } from "../worker/index";
import { isCustomerJob } from "../../../scripts/customer-collection.mts";
import { ALL_SCHEDULED_JOBS } from "../../../scripts/scheduled-jobs.mts";
import type { RunningVersion } from "../shared/running-version";
import { COMMAND_PATHS, JOBS_NOT_RUN, NOT_STANDALONE_FEATURES, STANDALONE_ROUTES, type Role, type StandaloneRoute } from "./customer-mode-routes";

const entry = vi.hoisted(() => ({ reached: 0, role: null as string | null }));
const ORIGIN = "https://tower.example.com";
const WORKSPACE = "0000000a-0000-4000-8000-00000000000a";
const PERSON = "00000000-0000-4000-8000-0000000000aa";
const SESSION = "00000000-0000-4000-8000-0000000000cc";

// Admission is the real one. Only the two reads behind it are doubles: who the
// caller is in this workspace (`role`, null for a stranger), and its store.
vi.mock("../../../scripts/workspace-entry.mts", async (original) => {
  const actual = await original<{ withWorkspaceEntry: typeof withWorkspaceEntry }>();
  const adapters = {
    async openIdentity() {
      return {
        async admissionMembership(_headers: Headers, workspaceId: string) {
          return entry.role === null ? null : { principalId: PERSON, sessionId: SESSION, workspaceId, role: entry.role,
            workspaceStatus: "active", expiresAt: new Date(Date.now() + 60_000).toISOString() };
        },
        async workspaceSummary() { return { status: "active" }; },
        async close() {},
      };
    },
    async withStore() { throw new Error("No store in this test"); },
  } as unknown as WorkspaceEntryDependencies;
  return { ...actual, withWorkspaceEntry: (env: object, request: Request, work: Parameters<typeof withWorkspaceEntry>[2]) =>
    actual.withWorkspaceEntry(env, request, (call) => { entry.reached++; return work(call); }, adapters) };
});
afterEach(() => { entry.reached = 0; entry.role = null; });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const method = (route: string) => route.slice(0, route.indexOf(" "));
const pattern = (route: string) => route.slice(route.indexOf(" ") + 1).replace(/\?.*$/u, "");
const SAMPLES: Readonly<Record<string, string>> = { asset: "example.com", provider: "bing-webmaster", number: "1", task: "abc-1", journey: "example" };
const samplePath = (route: string) => pattern(route).replace(/:([a-z]+)/gu, (_match, name: string) => SAMPLES[name]!);

function ask(row: StandaloneRoute, headers: Record<string, string>): Request {
  const hasBody = row.body !== undefined;
  return new Request(ORIGIN + samplePath(row.route) + (row.query ?? ""), {
    method: method(row.route),
    headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", cookie: "session=example", ...(hasBody ? { "content-type": "application/json" } : {}), ...headers },
    ...(hasBody ? { body: JSON.stringify(row.body) } : {}),
  });
}
function browserHeaders(row: StandaloneRoute): Record<string, string> {
  return row.board ? { authorization: `Bearer noticeos-tasks/${WORKSPACE}/${SESSION}` }
    : { "x-noticeos-workspace-id": WORKSPACE, "x-noticeos-session-id": SESSION };
}
const database = "postgres://reader:secret@database.example.com:5432/notice";
function environment(profile: "hosted" | "demo"): TowerEnv {
  const refused = async () => { throw new Error("No ingest in this test"); };
  return { NOTICEOS_WORKSPACE_PROFILE: profile, NOTICEOS_WORKSPACE_ORIGIN: ORIGIN, NOTICEOS_WORKSPACE_DATABASE_URL: database,
    NOTICEOS_IDENTITY_DATABASE_URL: database, NOTICEOS_IDENTITY_SESSION_SECRET: "x".repeat(32), NOTICEOS_DEMO_WORKSPACE_ID: WORKSPACE,
    INGEST: new Proxy({}, { get: (_target, name) => (name === "then" ? undefined : refused) }) } as unknown as TowerEnv;
}
/** Whether admission let this caller through to the feature's own code. */
async function reaches(row: StandaloneRoute, caller: Role | null, profile: "hosted" | "demo" = "hosted"): Promise<{ reached: boolean; status: number }> {
  entry.reached = 0;
  entry.role = caller;
  const response = await worker.fetch(ask(row, browserHeaders(row)), environment(profile), { waitUntil: () => undefined });
  await response.body?.cancel();
  return { reached: entry.reached > 0, status: response.status };
}

/** Every `/api/...` address written in a file, as the paths it stands for. */
function addresses(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node)) found.push(node.text);
    else if (ts.isTemplateExpression(node)) found.push(node.head.text + node.templateSpans.map((span) => `:x${span.literal.text}`).join(""));
    else if (ts.isRegularExpressionLiteral(node)) found.push(...patternAddresses(node.text));
    ts.forEachChild(node, visit);
  };
  visit(source);
  // What follows a path without a slash is its query, written as a value.
  return found.filter((text) => /^\/api\/[a-z0-9]/u.test(text)).map((text) => text.replace(/[?#].*$|(?<!\/):x.*$/u, "").replace(/\/$/u, ""));
}
/** `^\/api\/assets\/([^/]+)\/(a|b)$` is /api/assets/:x/a and /api/assets/:x/b. */
function patternAddresses(literal: string): string[] {
  const body = literal.slice(1, literal.lastIndexOf("/"));
  if (!body.startsWith("^\\/api\\/")) return [];
  const value = /\(\[\^\/\]\+\)|\[\^\/\]\+|\(\.\+\)|\(\[1-9\]\\d\*\)|\(\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\{0,252\}\)|\(\[A-Za-z\]\[A-Za-z0-9_-\]\{0,59\}\)|\(\[a-z\]\+\)|\(\[a-z\]\[a-z0-9-\]\{0,63\}\)/gu;
  const expand = (form: string): string[] => {
    const group = /\((?:\?:)?([^()]*)\)(\?)?/u.exec(form);
    if (!group) return [form];
    return [...group[1]!.split("|"), ...(group[2] ? [""] : [])].flatMap((choice) => expand(form.replace(group[0], choice)));
  };
  return expand(body.replace(/^\^|\$$/gu, "").replace(value, ":x").replaceAll("\\/", "/"));
}
function sources(folder: string): string[] {
  return readdirSync(path.join(REPO, folder), { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$|\.mts$/u.test(name) && !/\.d\.m?ts$|\.test\./u.test(name)).map((name) => path.join(REPO, folder, name));
}
const matches = (known: string, address: string) => {
  const left = known.split("/"), right = address.split("/");
  return left.length === right.length && left.every((part, index) => part === right[index] || part.startsWith(":") || right[index]!.startsWith(":"));
};

describe("the standalone addresses", () => {
  // The Worker, the local server's own lanes, what they share, and what a page asks for.
  const files = ["apps/tower/worker", "apps/tower/vite", "apps/tower/shared", "apps/tower/src/lib", "packages/contract/src"].flatMap(sources)
    .concat(path.join(REPO, "scripts/change-topics.mts"));
  const listed = [...new Set(STANDALONE_ROUTES.map((row) => pattern(row.route)))];

  it("are each listed with what customer mode does", () => {
    const known = [...listed, ...Object.keys(NOT_STANDALONE_FEATURES)];
    const unlisted = new Map<string, string>();
    for (const file of files) {
      for (const address of addresses(file)) {
        // A shared prefix such as `/api/tasks` + `/` names no address by itself.
        const prefix = known.some((entry) => entry.startsWith(`${address}/`));
        if (!prefix && !known.some((entry) => matches(entry, address)) && !/^\/api\/(?:auth|agent-access|runner|invalid|integrations\/:x)(?:\/|$)/u.test(address)) {
          unlisted.set(address, path.relative(REPO, file));
        }
      }
    }
    expect(Object.fromEntries(unlisted), "add each address to customer-mode-routes.ts").toEqual({});
  });

  it("are still in the source when listed", () => {
    const found = new Set(files.flatMap(addresses));
    // The command door's addresses are built from its prefix.
    const written = listed.filter((entry) => !entry.startsWith("/api/runner/"));
    expect(written.filter((entry) => ![...found].some((address) => matches(entry, address)))).toEqual([]);
  });

  it("list a command's address with what covers it", () => {
    const dispatcher = path.join(REPO, "workers/ingest/src/index.ts");
    const asked = [...addresses(dispatcher), "/healthz"];
    expect(asked.filter((address) => !Object.hasOwn(COMMAND_PATHS, address) && !Object.hasOwn(NOT_STANDALONE_FEATURES, address))).toEqual([]);
    expect(Object.keys(COMMAND_PATHS).filter((address) => !asked.includes(address))).toEqual([]);
  });
});

describe("the standalone scheduled jobs", () => {
  it("each run in customer mode or are listed with why not", () => {
    // Customer mode starts a backup from its own server, not as a workspace's job.
    const runs = (job: string) => job === "backup" || isCustomerJob(job);
    expect(ALL_SCHEDULED_JOBS.map((job) => job.id).filter((job) => !runs(job)).sort()).toEqual(Object.keys(JOBS_NOT_RUN).sort());
  });
});

describe("customer mode", () => {
  const least: Readonly<Record<Role, readonly Role[]>> = { viewer: ["viewer", "operator", "owner"], operator: ["operator", "owner"], owner: ["owner"] };
  const rows = STANDALONE_ROUTES.map((row) => [row.route, row] as const);
  const served = rows.filter(([, row]) => row.customer.is === "served");

  it.each(served)("serves %s to the roles that may use it and to nobody else", async (_route, row) => {
    if (row.customer.is !== "served") return;
    for (const role of ["viewer", "operator", "owner"] as const) {
      expect({ role, ...(await reaches(row, role)) }).toMatchObject({ role, reached: least[row.customer.from].includes(role) });
    }
    // A signed-out visitor and a member of another workspace have no role here.
    expect(await reaches(row, null)).toEqual({ reached: false, status: 403 });
    expect((await reaches(row, null, "demo")).reached, "the public demo").toBe(row.customer.demo === true);
  });

  it.each(rows.filter(([, row]) => row.customer.is === "left out" || row.customer.is === "missing"))(
    "does not answer %s, even for the owner", async (_route, row) => {
      expect((await reaches(row, "owner")).reached).toBe(false);
      expect((await reaches(row, null, "demo")).reached).toBe(false);
    });

  it("tells the running version to a person who signed in, and to nobody else", async () => {
    const version: RunningVersion = { commit: "c0ffee1".padEnd(40, "0"), committedAt: "2026-09-04T12:00:00.000Z", modified: false, since: "2026-09-05T08:30:00.000Z" };
    const answer = (path: string, caller: Role | null, profile: "hosted" | "demo" = "hosted") => {
      entry.role = caller;
      return worker.fetch(new Request(ORIGIN + path, { headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", cookie: "session=example",
        "x-noticeos-workspace-id": WORKSPACE, "x-noticeos-session-id": SESSION } }), { ...environment(profile), NOTICEOS_RUNNING_VERSION: version }, { waitUntil: () => undefined });
    };
    expect(await (await answer("/api/version", "viewer")).json()).toEqual({ version });
    const open = ["/api/version", "/api/health", "/api/app-release", "/api/settings", "/api/wall", "/api/session"];
    for (const profile of ["hosted", "demo"] as const) {
      for (const path of open) {
        const response = await answer(path, null, profile);
        const said = JSON.stringify([...response.headers]) + await response.text();
        expect({ profile, path, told: [version.commit.slice(0, 7), version.committedAt, version.since!].filter((fact) => said.includes(fact)) })
          .toEqual({ profile, path, told: [] });
      }
    }
  });

  it.each(rows.filter(([, row]) => row.customer.is === "own check"))("refuses %s without its own proof", async (_route, row) => {
    expect((await reaches(row, "owner")).reached).toBe(false);
  });
});
